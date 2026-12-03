import { CheckCircle2, Loader2, Pause, PenTool, Play, RotateCcw, Volume2, XCircle } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { AiChalkboardStep, AiQuestionLessonResponse, ChalkboardStroke, ChalkboardStrokeKind } from '../shared/types';

interface AiChalkboardCanvasProps {
  lesson: AiQuestionLessonResponse;
  isSpeaking: boolean;
  isAudioLoading: boolean;
  audioProgress: number; // 0..1 when audio is playing
  audioError: string | null;
  labels: {
    modeDraw: string;
    modeWritten: string;
    playVoice: string;
    pauseVoice: string;
    replayDraw: string;
    stepLabel: string;
    yourAnswer: string;
    correctAnswer: string;
    ruleTip: string;
  };
  onToggleVoice: () => void;
}

const BOARD_W = 640;
const BOARD_H = 340;
const MARGIN_X = 72;
const CHALK_FALLBACK_COLORS = ['#38BDF8', '#22C55E', '#FACC15', '#F97316', '#A78BFA'];
const VALID_KINDS = new Set<ChalkboardStrokeKind>(['line', 'circle', 'rect', 'arrow', 'curve', 'label']);

function clamp(n: number, min: number, max: number): number {
  if (!Number.isFinite(n)) return min;
  return Math.max(min, Math.min(max, n));
}

function safeStr(val: unknown, fallback = ''): string {
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return fallback;
}

function safeNum(val: unknown, fallback: number): number {
  if (val === null || val === undefined || val === '') return fallback;
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
}

function normalizeStroke(raw: unknown, idx: number): ChalkboardStroke | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  const rawKind = safeStr(obj.kind, 'line').toLowerCase() as ChalkboardStrokeKind;
  const kind: ChalkboardStrokeKind = VALID_KINDS.has(rawKind) ? rawKind : 'line';
  const color = safeStr(obj.color).trim() || CHALK_FALLBACK_COLORS[idx % CHALK_FALLBACK_COLORS.length];
  const x1 = clamp(safeNum(obj.x1, 140), 85, BOARD_W - 24);
  const y1 = clamp(safeNum(obj.y1, 150), 72, BOARD_H - 30);

  return {
    kind,
    color,
    x1,
    y1,
    x2: obj.x2 !== undefined ? safeNum(obj.x2, x1 + 60) : undefined,
    y2: obj.y2 !== undefined ? safeNum(obj.y2, y1) : undefined,
    r: obj.r !== undefined ? safeNum(obj.r, 24) : undefined,
    cx: obj.cx !== undefined ? safeNum(obj.cx, x1 + 30) : undefined,
    cy: obj.cy !== undefined ? safeNum(obj.cy, y1 - 30) : undefined,
    text: obj.text !== undefined ? safeStr(obj.text) : undefined,
  };
}

function getStrokeEndpoint(s: ChalkboardStroke | null | undefined, t: number): [number, number] {
  if (!s) return [200, 160];
  const progress = clamp(t, 0, 1);
  const x1 = clamp(safeNum(s.x1, 140), 85, BOARD_W - 24);
  const y1 = clamp(safeNum(s.y1, 150), 72, BOARD_H - 30);
  const x2 = clamp(safeNum(s.x2, x1 + 40), 85, BOARD_W - 24);
  const y2 = clamp(safeNum(s.y2, y1), 72, BOARD_H - 30);

  if (s.kind === 'line' || s.kind === 'arrow') {
    return [x1 + (x2 - x1) * progress, y1 + (y2 - y1) * progress];
  }
  if (s.kind === 'curve') {
    const cx = clamp(safeNum(s.cx, (x1 + x2) / 2), 85, BOARD_W - 24);
    const cy = clamp(safeNum(s.cy, y1 - 35), 72, BOARD_H - 30);
    const mt = 1 - progress;
    return [
      mt * mt * x1 + 2 * mt * progress * cx + progress * progress * x2,
      mt * mt * y1 + 2 * mt * progress * cy + progress * progress * y2,
    ];
  }
  if (s.kind === 'circle') {
    const r = clamp(safeNum(s.r, 22), 8, 90);
    const angle = -Math.PI / 2 + Math.PI * 2 * progress;
    return [x1 + Math.cos(angle) * r, y1 + Math.sin(angle) * r];
  }
  if (s.kind === 'rect') {
    const w = clamp(safeNum(s.x2, 60), 12, 260);
    const h = clamp(safeNum(s.y2, 40), 12, 180);
    return [x1 + w * progress, y1 + h * (progress > 0.5 ? 1 : progress * 2)];
  }
  const labelLen = safeStr(s.text).length || 6;
  return [x1 + Math.min(90, labelLen * 7) * progress, y1];
}

function renderStroke(
  s: ChalkboardStroke | null | undefined,
  key: string,
  progress: number,
  colorIdx = 0
) {
  if (!s) return null;
  const color = safeStr(s.color).trim() || CHALK_FALLBACK_COLORS[colorIdx % CHALK_FALLBACK_COLORS.length];
  const x1 = clamp(safeNum(s.x1, 140), 85, BOARD_W - 24);
  const y1 = clamp(safeNum(s.y1, 150), 72, BOARD_H - 30);
  const p = clamp(progress, 0, 1);

  if (s.kind === 'circle') {
    const r = clamp(safeNum(s.r, 22), 8, 90);
    const circ = 2 * Math.PI * r;
    return (
      <circle
        key={key}
        cx={x1}
        cy={y1}
        r={r}
        fill="none"
        stroke={color}
        strokeWidth="2.8"
        strokeLinecap="round"
        strokeDasharray={circ}
        strokeDashoffset={circ * (1 - p)}
      />
    );
  }

  if (s.kind === 'rect') {
    const w = clamp(safeNum(s.x2, 70), 12, 260);
    const h = clamp(safeNum(s.y2, 44), 12, 180);
    const perim = 2 * (w + h);
    return (
      <rect
        key={key}
        x={x1}
        y={y1}
        width={w}
        height={h}
        rx="6"
        fill={color}
        fillOpacity={0.08 * p}
        stroke={color}
        strokeWidth="2.5"
        strokeDasharray={perim}
        strokeDashoffset={perim * (1 - p)}
      />
    );
  }

  if (s.kind === 'curve') {
    const x2 = clamp(safeNum(s.x2, x1 + 60), 85, BOARD_W - 24);
    const y2 = clamp(safeNum(s.y2, y1), 72, BOARD_H - 30);
    const cx = clamp(safeNum(s.cx, (x1 + x2) / 2), 85, BOARD_W - 24);
    const cy = clamp(safeNum(s.cy, y1 - 35), 72, BOARD_H - 30);
    const pathLen = 320;
    return (
      <path
        key={key}
        d={`M ${x1} ${y1} Q ${cx} ${cy} ${x2} ${y2}`}
        fill="none"
        stroke={color}
        strokeWidth="2.8"
        strokeLinecap="round"
        strokeDasharray={pathLen}
        strokeDashoffset={pathLen * (1 - p)}
      />
    );
  }

  if (s.kind === 'label') {
    const txt = safeStr(s.text).slice(0, 36);
    if (!txt) return null;
    const shownChars = Math.max(1, Math.ceil(txt.length * p));
    return (
      <text
        key={key}
        x={x1}
        y={y1}
        fill={color}
        fontSize="16"
        fontWeight="700"
        fontFamily="system-ui, sans-serif"
        opacity={0.35 + 0.65 * p}
      >
        {txt.slice(0, shownChars)}
      </text>
    );
  }

  // line or arrow
  const x2 = clamp(safeNum(s.x2, x1 + 60), 85, BOARD_W - 24);
  const y2 = clamp(safeNum(s.y2, y1), 72, BOARD_H - 30);
  const len = Math.max(1, Math.hypot(x2 - x1, y2 - y1));
  const angle = Math.atan2(y2 - y1, x2 - x1);
  const headLen = 9;

  return (
    <g key={key}>
      <line
        x1={x1}
        y1={y1}
        x2={x2}
        y2={y2}
        stroke={color}
        strokeWidth="2.8"
        strokeLinecap="round"
        strokeDasharray={len}
        strokeDashoffset={len * (1 - p)}
      />
      {s.kind === 'arrow' && p > 0.85 && (
        <path
          d={`M ${x2 - headLen * Math.cos(angle - Math.PI / 6)} ${y2 - headLen * Math.sin(angle - Math.PI / 6)} L ${x2} ${y2} L ${x2 - headLen * Math.cos(angle + Math.PI / 6)} ${y2 - headLen * Math.sin(angle + Math.PI / 6)}`}
          fill="none"
          stroke={color}
          strokeWidth="2.6"
          strokeLinecap="round"
          strokeLinejoin="round"
        />
      )}
    </g>
  );
}

export function AiChalkboardCanvas({
  lesson,
  isSpeaking,
  isAudioLoading,
  audioProgress,
  audioError,
  labels,
  onToggleVoice,
}: AiChalkboardCanvasProps) {
  const uid = useId().replace(/:/g, '');
  const gridPatternId = `chalkGrid_${uid}`;
  const orbGlowId = `cursorOrbGlow_${uid}`;
  const orbBodyId = `cursorOrbBody_${uid}`;

  const boardHeading = safeStr(lesson?.boardHeading, safeStr(lesson?.question, 'AI Doska').slice(0, 32));
  const explanation = safeStr(lesson?.explanation);
  const ruleTip = safeStr(lesson?.ruleTip);
  const yourAnswer = safeStr(lesson?.yourAnswer, '—');
  const correctAnswer = safeStr(lesson?.correctAnswer, '—');
  const questionText = safeStr(lesson?.question);

  const steps = useMemo<AiChalkboardStep[]>(() => {
    const rawSteps = Array.isArray(lesson?.steps) ? lesson.steps : [];
    const cleaned = rawSteps
      .map((raw, sIdx): AiChalkboardStep | null => {
        if (!raw || typeof raw !== 'object') return null;
        const obj = raw as unknown as Record<string, unknown>;
        const rawStrokes = Array.isArray(obj.strokes) ? obj.strokes : [];
        const strokes = rawStrokes
          .map((st, kIdx) => normalizeStroke(st, sIdx + kIdx))
          .filter((st): st is ChalkboardStroke => st !== null);

        const boardNote = safeStr(obj.boardNote).trim() || undefined;
        const spokenLine = safeStr(obj.spokenLine, explanation || correctAnswer);
        return {
          boardNote,
          spokenLine,
          strokes:
            strokes.length > 0
              ? strokes
              : [
                  {
                    kind: 'rect',
                    color: CHALK_FALLBACK_COLORS[sIdx % CHALK_FALLBACK_COLORS.length],
                    x1: 115,
                    y1: 95 + sIdx * 48,
                    x2: 195,
                    y2: 36,
                  },
                  {
                    kind: 'label',
                    color: '#F8FAFC',
                    x1: 128,
                    y1: 118 + sIdx * 48,
                    text: (boardNote || correctAnswer).slice(0, 22),
                  },
                ],
        };
      })
      .filter((s): s is AiChalkboardStep => s !== null);

    if (cleaned.length > 0) return cleaned;

    return [
      {
        boardNote: correctAnswer.slice(0, 26),
        spokenLine: explanation || correctAnswer,
        strokes: [
          { kind: 'rect', color: '#38BDF8', x1: 120, y1: 120, x2: 190, y2: 70 },
          { kind: 'label', color: '#FACC15', x1: 136, y1: 160, text: correctAnswer.slice(0, 24) },
        ],
      },
    ];
  }, [lesson, explanation, correctAnswer]);

  const [activeStepIdx, setActiveStepIdx] = useState(0);
  const [stepProgress, setStepProgress] = useState(0);
  const [playNonce, setPlayNonce] = useState(0);
  const lastAudioBucketRef = useRef(-1);

  // Reset animation cleanly when lesson or replay changes
  useEffect(() => {
    setActiveStepIdx(0);
    setStepProgress(0);
    lastAudioBucketRef.current = -1;
  }, [questionText, boardHeading, playNonce]);

  // Sync active step to voice playback progress only when audio crosses step boundary
  useEffect(() => {
    if (!isSpeaking || steps.length <= 1) {
      lastAudioBucketRef.current = -1;
      return;
    }
    const safeProgress = clamp(audioProgress, 0, 0.9999);
    const mapped = Math.min(steps.length - 1, Math.floor(safeProgress * steps.length));
    if (mapped !== lastAudioBucketRef.current) {
      lastAudioBucketRef.current = mapped;
      setActiveStepIdx(mapped);
      setStepProgress(0);
    }
  }, [isSpeaking, audioProgress, steps.length]);

  // Animate active step strokes from 0 -> 1, and auto-advance steps when not locked by audio
  useEffect(() => {
    let rafId = 0;
    const start = performance.now();
    const drawMs = 1350;

    const tick = (now: number) => {
      const p = clamp((now - start) / drawMs, 0, 1);
      setStepProgress(p);
      if (p < 1) {
        rafId = requestAnimationFrame(tick);
      }
    };

    rafId = requestAnimationFrame(tick);

    let advanceTimer: ReturnType<typeof setTimeout> | undefined;
    if (!isSpeaking && activeStepIdx < steps.length - 1) {
      advanceTimer = setTimeout(() => {
        setActiveStepIdx((prev) => Math.min(steps.length - 1, prev + 1));
      }, 3600);
    }

    return () => {
      cancelAnimationFrame(rafId);
      if (advanceTimer) clearTimeout(advanceTimer);
    };
  }, [activeStepIdx, steps.length, isSpeaking, playNonce]);

  const safeStepIdx = clamp(activeStepIdx, 0, Math.max(0, steps.length - 1));
  const currentStep = steps[safeStepIdx] ?? steps[0];

  // Compute live glowing cursor orb position (matching image_a153d882.png)
  const cursorPos = useMemo<[number, number]>(() => {
    const strokes = Array.isArray(currentStep?.strokes) ? currentStep.strokes : [];
    if (strokes.length === 0) {
      return [380, 125 + safeStepIdx * 48];
    }
    const noteText = safeStr(currentStep?.boardNote);
    if (stepProgress >= 0.96 && noteText) {
      return [375 + Math.min(180, noteText.length * 7), 115 + safeStepIdx * 48];
    }
    const scaled = clamp(stepProgress, 0, 1) * strokes.length;
    const strokeIdx = clamp(Math.floor(scaled), 0, strokes.length - 1);
    const localT = clamp(scaled - strokeIdx, 0, 1);
    return getStrokeEndpoint(strokes[strokeIdx], localT);
  }, [currentStep, stepProgress, safeStepIdx]);

  const headingWidth = Math.min(340, Math.max(130, boardHeading.length * 10.5));

  return (
    <div className="space-y-4">
      {/* Top Action Controls */}
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-bold text-slate-600 dark:text-slate-300">
          <PenTool className="h-4 w-4 text-sky-500" />
          <span>{labels.modeDraw}</span>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={onToggleVoice}
            disabled={isAudioLoading}
            className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 hover:bg-blue-700 disabled:opacity-60 px-3.5 py-2 text-xs font-bold text-white shadow-sm cursor-pointer transition-colors"
          >
            {isAudioLoading ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : isSpeaking ? (
              <Pause className="h-3.5 w-3.5" />
            ) : (
              <Volume2 className="h-3.5 w-3.5" />
            )}
            <span>{isSpeaking ? labels.pauseVoice : labels.playVoice}</span>
          </button>

          <button
            type="button"
            onClick={() => setPlayNonce((n) => n + 1)}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-200 dark:border-slate-700 bg-white dark:bg-slate-800 px-3 py-2 text-xs font-bold text-slate-700 dark:text-slate-200 hover:bg-slate-50 dark:hover:bg-slate-700 cursor-pointer transition-colors"
          >
            <RotateCcw className="h-3.5 w-3.5" />
            <span>{labels.replayDraw}</span>
          </button>
        </div>
      </div>

      {audioError && (
        <p className="text-xs font-medium text-amber-600 dark:text-amber-400">
          {audioError}
        </p>
      )}

      {/* Dark Notebook Chalkboard Canvas (matching image_a153d882.png) */}
      <div className="relative rounded-2xl border border-slate-800 bg-[#080E1C] shadow-2xl overflow-hidden">
        <svg
          viewBox={`0 0 ${BOARD_W} ${BOARD_H}`}
          className="w-full h-auto block select-none"
          role="img"
          aria-label={boardHeading}
        >
          <defs>
            <pattern id={gridPatternId} width="32" height="32" patternUnits="userSpaceOnUse">
              <path
                d="M 32 0 L 0 0 0 32"
                fill="none"
                stroke="rgba(148, 163, 184, 0.08)"
                strokeWidth="1"
              />
            </pattern>
            <radialGradient id={orbGlowId} cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#94A3B8" stopOpacity="0.45" />
              <stop offset="60%" stopColor="#38BDF8" stopOpacity="0.18" />
              <stop offset="100%" stopColor="#0F172A" stopOpacity="0" />
            </radialGradient>
            <radialGradient id={orbBodyId} cx="35%" cy="30%" r="70%">
              <stop offset="0%" stopColor="#475569" />
              <stop offset="65%" stopColor="#1E293B" />
              <stop offset="100%" stopColor="#090D16" />
            </radialGradient>
          </defs>

          {/* Notebook Grid Background */}
          <rect width={BOARD_W} height={BOARD_H} fill="#080E1C" />
          <rect width={BOARD_W} height={BOARD_H} fill={`url(#${gridPatternId})`} />

          {/* Red Vertical Margin Line */}
          <line
            x1={MARGIN_X}
            y1="0"
            x2={MARGIN_X}
            y2={BOARD_H}
            stroke="rgba(239, 68, 68, 0.28)"
            strokeWidth="1.2"
          />

          {/* Top-Left Underlined Chalk Title (like "Fotosintez jarayoni") */}
          <text
            x={MARGIN_X + 20}
            y="40"
            fill="#F8FAFC"
            fontSize="20"
            fontWeight="700"
            fontFamily="system-ui, sans-serif"
          >
            {boardHeading}
          </text>
          <line
            x1={MARGIN_X + 20}
            y1="48"
            x2={MARGIN_X + 20 + headingWidth}
            y2="48"
            stroke="#38BDF8"
            strokeWidth="2.4"
            strokeLinecap="round"
          />
          <line
            x1={MARGIN_X + 24}
            y1="53"
            x2={MARGIN_X + 16 + headingWidth}
            y2="53"
            stroke="#38BDF8"
            strokeOpacity="0.7"
            strokeWidth="1.6"
            strokeLinecap="round"
          />

          {/* Render All Completed Steps + Active Step Strokes */}
          {steps.map((step, sIdx) => {
            if (sIdx > safeStepIdx) return null;
            const isActive = sIdx === safeStepIdx;
            const strokes = Array.isArray(step.strokes) ? step.strokes : [];
            const noteText = safeStr(step.boardNote);

            return (
              <g key={`step_${sIdx}`}>
                {strokes.map((stroke, kIdx) => {
                  if (!isActive) {
                    return renderStroke(stroke, `s_${sIdx}_${kIdx}`, 1, sIdx + kIdx);
                  }
                  const scaled = stepProgress * strokes.length;
                  const localP = clamp(scaled - kIdx, 0, 1);
                  if (localP <= 0) return null;
                  return renderStroke(stroke, `s_${sIdx}_${kIdx}`, localP, sIdx + kIdx);
                })}

                {/* Right-side step handwritten note */}
                {noteText && (
                  <text
                    x="365"
                    y={116 + sIdx * 48}
                    fill="#F1F5F9"
                    fontSize="16"
                    fontWeight="700"
                    fontFamily="system-ui, sans-serif"
                    opacity={isActive ? clamp((stepProgress - 0.35) * 1.8, 0, 1) : 0.92}
                  >
                    {sIdx + 1}. {noteText}
                  </text>
                )}
              </g>
            );
          })}

          {/* Glowing Smiling AI Cursor Orb (matching image_a153d882.png) */}
          <g
            transform={`translate(${cursorPos[0]}, ${cursorPos[1]})`}
            style={{ transition: 'transform 70ms linear' }}
          >
            <circle r="24" fill={`url(#${orbGlowId})`} />
            <circle
              r="11.5"
              fill={`url(#${orbBodyId})`}
              stroke="#64748B"
              strokeOpacity="0.65"
              strokeWidth="1"
            />
            <circle cx="-3.6" cy="-1.5" r="1.5" fill="#F8FAFC" />
            <circle cx="3.6" cy="-1.5" r="1.5" fill="#F8FAFC" />
          </g>
        </svg>

        {/* Bottom Synchronized Subtitle Pill + Step Dots (matching image_a153d882.png) */}
        <div className="px-3 sm:px-6 pb-3 sm:pb-4 -mt-2 relative z-10 flex flex-col items-center gap-2.5">
          <div className="w-full max-w-2xl rounded-2xl border border-slate-700/80 bg-[#0F172A]/95 px-4 py-2.5 text-center shadow-lg">
            <p className="text-xs sm:text-sm font-medium text-slate-100 leading-relaxed">
              {safeStr(currentStep?.spokenLine) || explanation || correctAnswer}
            </p>
          </div>

          {/* Interactive Step Switcher Dots */}
          <div className="flex flex-wrap items-center justify-center gap-1.5">
            {steps.map((_, idx) => (
              <button
                key={idx}
                type="button"
                onClick={() => {
                  setActiveStepIdx(idx);
                  setStepProgress(0);
                }}
                className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-bold transition-colors cursor-pointer ${
                  safeStepIdx === idx
                    ? 'bg-sky-500 text-slate-950'
                    : idx < safeStepIdx
                      ? 'bg-slate-800 text-sky-300 hover:bg-slate-700'
                      : 'bg-slate-900 text-slate-400 hover:bg-slate-800'
                }`}
              >
                {safeStepIdx === idx && <Play className="h-2.5 w-2.5 fill-current" />}
                <span>
                  {labels.stepLabel} {idx + 1}
                </span>
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Written Breakdown & Rule Tip Below Board (Yozib tushuntirish) */}
      <div className="rounded-2xl border border-slate-200 dark:border-slate-800 bg-slate-50/80 dark:bg-slate-950/60 p-4 space-y-3">
        <div className="flex items-center gap-2 text-xs font-bold text-slate-600 dark:text-slate-300">
          <CheckCircle2 className="h-4 w-4 text-emerald-500" />
          <span>{labels.modeWritten}</span>
        </div>

        <div className="grid grid-cols-1 sm:grid-cols-2 gap-2 text-xs">
          <div className="rounded-xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 px-3 py-2 text-red-800 dark:text-red-200 flex items-center gap-2">
            <XCircle className="h-4 w-4 shrink-0" />
            <div className="min-w-0">
              <span className="block font-semibold opacity-80">{labels.yourAnswer}:</span>
              <span className="font-bold">{yourAnswer}</span>
            </div>
          </div>

          <div className="rounded-xl border border-emerald-200 dark:border-emerald-900/60 bg-emerald-50 dark:bg-emerald-950/30 px-3 py-2 text-emerald-800 dark:text-emerald-200 flex items-center gap-2">
            <CheckCircle2 className="h-4 w-4 shrink-0" />
            <div className="min-w-0">
              <span className="block font-semibold opacity-80">{labels.correctAnswer}:</span>
              <span className="font-bold">{correctAnswer}</span>
            </div>
          </div>
        </div>

        {explanation && (
          <p className="text-sm text-slate-700 dark:text-slate-200 leading-relaxed">
            {explanation}
          </p>
        )}

        {ruleTip && (
          <div className="rounded-xl bg-amber-50 dark:bg-amber-950/30 border border-amber-200 dark:border-amber-800/60 px-3.5 py-2 text-xs text-amber-900 dark:text-amber-200">
            <strong className="font-bold">{labels.ruleTip}:</strong> {ruleTip}
          </div>
        )}
      </div>
    </div>
  );
}
