import {
  AlertCircle,
  ArrowUp,
  CheckCircle2,
  Loader2,
  RefreshCw,
  Sparkles,
  Volume2,
  XCircle,
} from 'lucide-react';
import { FormEvent, useEffect, useMemo, useRef, useState } from 'react';
import { TRANSLATIONS } from '../i18n/translations';
import {
  AiDiagramSpec,
  AiQuestionLessonResponse,
  AnswerAttempt,
  Language,
  SubjectId,
} from '../shared/types';
import { soundEngine } from '../sounds/soundEngine';
import { AiChalkboardCanvas } from './AiChalkboardCanvas';
import { AiVisualBoard } from './AiVisualBoard';
import { ErrorBoundary } from './ErrorBoundary';

interface AiMistakeTutorProps {
  playerName: string;
  subject: SubjectId;
  language: Language;
  correctCount: number;
  wrongCount: number;
  attempts: AnswerAttempt[];
}

interface ChatMessage {
  id: string;
  role: 'user' | 'assistant';
  text: string;
  spokenText?: string;
  diagram?: AiDiagramSpec;
}

function safeText(val: unknown, fallback = ''): string {
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return fallback;
}

function resolveAttemptText(attempt: AnswerAttempt, lang: Language) {
  const loc = attempt?.localized?.[lang];
  const question = safeText(loc?.text ?? attempt?.text, '—');
  const yourAnswer =
    attempt?.chosenIndex >= 0 && loc?.options?.[attempt.chosenIndex]
      ? safeText(loc.options[attempt.chosenIndex], '—')
      : safeText(attempt?.chosenText, '—');
  const correctAnswer = safeText(
    loc?.options?.[attempt?.correctIndex] ?? attempt?.correctText,
    '—'
  );
  return {
    questionId: safeText(attempt?.questionId, 'q'),
    question,
    yourAnswer,
    correctAnswer,
    correct: Boolean(attempt?.correct),
  };
}

async function readJsonSafe<T>(res: Response): Promise<T | null> {
  const raw = await res.text();
  if (!raw) return null;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return null;
  }
}

export function AiMistakeTutor({
  playerName,
  subject,
  language,
  correctCount,
  wrongCount,
  attempts,
}: AiMistakeTutorProps) {
  const t = TRANSLATIONS[language];
  const subjectName = t.subjects[subject]?.name ?? subject;

  const wrongAttempts = useMemo(
    () =>
      (Array.isArray(attempts) ? attempts : [])
        .filter((a) => a && !a.correct)
        .map((a) => resolveAttemptText(a, language)),
    [attempts, language]
  );

  const [selectedWrongIdx, setSelectedWrongIdx] = useState<number | null>(null);
  const [lessonLoading, setLessonLoading] = useState(false);
  const [lessonError, setLessonError] = useState<string | null>(null);
  const [activeLesson, setActiveLesson] = useState<AiQuestionLessonResponse | null>(null);
  const lessonCacheRef = useRef<Map<string, AiQuestionLessonResponse>>(new Map());

  // Audio playback state
  const [speakingId, setSpeakingId] = useState<string | null>(null);
  const [audioLoadingId, setAudioLoadingId] = useState<string | null>(null);
  const [audioProgress, setAudioProgress] = useState(0);
  const [audioError, setAudioError] = useState<string | null>(null);
  const audioRef = useRef<HTMLAudioElement | null>(null);
  const audioCacheRef = useRef<Map<string, string>>(new Map());

  // Follow-up chat state
  const [chatInput, setChatInput] = useState('');
  const [chatLoading, setChatLoading] = useState(false);
  const [chatMessages, setChatMessages] = useState<ChatMessage[]>([]);

  const stopAudio = () => {
    if (audioRef.current) {
      audioRef.current.pause();
      audioRef.current.currentTime = 0;
      audioRef.current = null;
    }
    setSpeakingId(null);
    setAudioProgress(0);
  };

  useEffect(() => {
    return () => {
      stopAudio();
    };
  }, []);

  // Reset active lesson if language or match attempts change
  useEffect(() => {
    setSelectedWrongIdx(null);
    setActiveLesson(null);
    setLessonError(null);
    stopAudio();
  }, [language, correctCount, wrongCount, subject]);

  const handlePlayVoice = async (
    clipId: string,
    textToSpeak: unknown,
    silentOnAutoplayBlock = false
  ) => {
    const cleanSpeech = safeText(textToSpeak).trim();
    if (!cleanSpeech) return;
    if (speakingId === clipId) {
      stopAudio();
      return;
    }

    stopAudio();
    setAudioError(null);

    try {
      let dataUrl = audioCacheRef.current.get(clipId);
      if (!dataUrl) {
        setAudioLoadingId(clipId);
        const res = await fetch('/api/ai/speak', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ text: cleanSpeech, language }),
        });
        const data = await readJsonSafe<{
          audioBase64?: string;
          mimeType?: string;
          error?: string;
        }>(res);
        if (!res.ok || !data?.audioBase64) {
          throw new Error(data?.error || 'Speech generation failed');
        }
        dataUrl = `data:${data.mimeType || 'audio/wav'};base64,${data.audioBase64}`;
        audioCacheRef.current.set(clipId, dataUrl);
      }

      const audio = new Audio(dataUrl);
      audioRef.current = audio;
      setSpeakingId(clipId);

      audio.ontimeupdate = () => {
        const dur = audio.duration || 1;
        setAudioProgress(Math.min(1, audio.currentTime / dur));
      };

      audio.onended = () => {
        setSpeakingId(null);
        setAudioProgress(0);
      };

      try {
        await audio.play();
      } catch (playErr) {
        setSpeakingId(null);
        if (!silentOnAutoplayBlock) {
          throw playErr;
        }
      }
    } catch (err) {
      setSpeakingId(null);
      setAudioError(err instanceof Error ? err.message : 'Audio failed');
    } finally {
      setAudioLoadingId(null);
    }
  };

  const handleSelectMistake = async (idx: number, forceRefresh = false) => {
    const item = wrongAttempts[idx];
    if (!item) return;

    try {
      soundEngine.click();
    } catch {
      // Ignore WebAudio failure
    }
    stopAudio();
    setAudioError(null);
    setSelectedWrongIdx(idx);
    setLessonError(null);

    const cacheKey = `${language}:${idx}:${item.question}`;
    if (!forceRefresh) {
      const cached = lessonCacheRef.current.get(cacheKey);
      if (cached) {
        setActiveLesson(cached);
        setLessonLoading(false);
        return;
      }
    }

    setActiveLesson(null);
    setLessonLoading(true);

    try {
      const res = await fetch('/api/ai/explain-question', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          playerName,
          subjectName,
          language,
          question: item.question,
          yourAnswer: item.yourAnswer,
          correctAnswer: item.correctAnswer,
        }),
      });
      const data = await readJsonSafe<AiQuestionLessonResponse & { error?: string }>(res);
      if (!res.ok || !data || typeof data !== 'object') {
        throw new Error(data?.error || 'AI service unavailable');
      }
      if (data.error && !data.explanation && !Array.isArray(data.steps)) {
        throw new Error(data.error);
      }

      const normalizedLesson: AiQuestionLessonResponse = {
        question: safeText(data.question, item.question),
        yourAnswer: safeText(data.yourAnswer, item.yourAnswer),
        correctAnswer: safeText(data.correctAnswer, item.correctAnswer),
        boardHeading: safeText(data.boardHeading, subjectName),
        explanation: safeText(data.explanation),
        ruleTip: safeText(data.ruleTip),
        spokenScript: safeText(data.spokenScript, safeText(data.explanation)),
        steps: Array.isArray(data.steps) ? data.steps : [],
      };

      lessonCacheRef.current.set(cacheKey, normalizedLesson);
      setActiveLesson(normalizedLesson);
      if (normalizedLesson.spokenScript.trim()) {
        void handlePlayVoice(`lesson_${language}_${idx}`, normalizedLesson.spokenScript, true);
      }
    } catch (err) {
      setLessonError(err instanceof Error ? err.message : 'Failed to load AI explanation.');
    } finally {
      setLessonLoading(false);
    }
  };

  const handleChatSubmit = async (e: FormEvent) => {
    e.preventDefault();
    const trimmed = chatInput.trim();
    if (!trimmed || chatLoading) return;

    soundEngine.click();
    const userMsg: ChatMessage = {
      id: `u_${Date.now()}`,
      role: 'user',
      text: trimmed,
    };
    setChatMessages((prev) => [...prev, userMsg]);
    setChatInput('');
    setChatLoading(true);

    try {
      const res = await fetch('/api/ai/chat', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          message: trimmed,
          subjectName,
          language,
          contextMistakes: wrongAttempts.slice(0, 5).map((m) => ({
            question: m.question,
            yourAnswer: m.yourAnswer,
            correctAnswer: m.correctAnswer,
          })),
          history: chatMessages.map((m) => ({ role: m.role, text: m.text })),
        }),
      });
      const data = await readJsonSafe<{
        reply: string;
        spokenReply?: string;
        diagram?: AiDiagramSpec;
        error?: string;
      }>(res);
      if (!res.ok || !data) {
        throw new Error(data?.error || 'AI chat failed');
      }

      setChatMessages((prev) => [
        ...prev,
        {
          id: `a_${Date.now()}`,
          role: 'assistant',
          text: data.reply,
          spokenText: data.spokenReply,
          diagram: data.diagram,
        },
      ]);
    } catch (err) {
      setChatMessages((prev) => [
        ...prev,
        {
          id: `err_${Date.now()}`,
          role: 'assistant',
          text: err instanceof Error ? err.message : 'AI error',
        },
      ]);
    } finally {
      setChatLoading(false);
    }
  };

  const activeLessonClipId =
    selectedWrongIdx !== null ? `lesson_${language}_${selectedWrongIdx}` : 'lesson_clip';

  return (
    <section className="rounded-3xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-900 shadow-lg overflow-hidden">
      {/* Top Friendly Robot Avatar & Header */}
      <div className="border-b border-slate-200/80 dark:border-slate-800 bg-gradient-to-b from-sky-50/90 to-white dark:from-slate-950 dark:to-slate-900 px-5 py-6 text-center">
        <div className="mx-auto mb-3 flex h-16 w-16 items-center justify-center rounded-full bg-gradient-to-br from-sky-400 via-blue-600 to-indigo-600 p-1 shadow-lg shadow-blue-500/25">
          <div className="flex h-full w-full items-center justify-center rounded-full bg-slate-950">
            <svg viewBox="0 0 48 48" className="h-11 w-11" aria-hidden="true">
              <rect x="8" y="10" width="32" height="24" rx="10" fill="#E2E8F0" />
              <rect x="13" y="15" width="22" height="14" rx="6" fill="#0F172A" />
              <circle cx="20" cy="21" r="2.2" fill="#38BDF8" />
              <circle cx="28" cy="21" r="2.2" fill="#38BDF8" />
              <path
                d="M20 25 Q24 28 28 25"
                stroke="#38BDF8"
                strokeWidth="2"
                strokeLinecap="round"
                fill="none"
              />
              <circle cx="24" cy="6" r="2.5" fill="#38BDF8" />
              <path d="M24 8v2" stroke="#94A3B8" strokeWidth="2" />
            </svg>
          </div>
        </div>

        <h2 className="font-display text-xl sm:text-2xl font-extrabold text-slate-900 dark:text-white">
          {t.aiTutorTitle}
        </h2>
        <p className="mt-1 text-xs sm:text-sm text-slate-600 dark:text-slate-300 max-w-xl mx-auto">
          {t.aiTutorSubtitle}
        </p>

        {/* Exact Right vs Wrong Counter Bar */}
        <div className="mt-4 inline-flex flex-wrap items-center justify-center gap-3 sm:gap-5 rounded-2xl border border-slate-200 dark:border-slate-800 bg-white dark:bg-slate-950 px-5 py-2.5 shadow-xs">
          <span className="text-xs font-bold text-slate-700 dark:text-slate-200">
            {subjectName}
          </span>
          <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">
            ·
          </span>
          <span className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-extrabold tabular-nums text-emerald-600 dark:text-emerald-400">
            <CheckCircle2 className="h-4 w-4" />
            <span>
              {correctCount} {t.aiRightCount}
            </span>
          </span>
          <span aria-hidden="true" className="text-slate-300 dark:text-slate-700">
            ·
          </span>
          <span className="inline-flex items-center gap-1.5 text-xs sm:text-sm font-extrabold tabular-nums text-red-600 dark:text-red-400">
            <XCircle className="h-4 w-4" />
            <span>
              {wrongCount} {t.aiWrongCount}
            </span>
          </span>
        </div>
      </div>

      {/* Main Body */}
      <div className="p-4 sm:p-6 space-y-5">
        {wrongAttempts.length === 0 ? (
          <div className="rounded-2xl border border-emerald-200 dark:border-emerald-800/60 bg-emerald-50/70 dark:bg-emerald-950/30 p-5 text-center">
            <p className="font-display text-lg font-extrabold text-emerald-800 dark:text-emerald-200">
              {t.aiPerfectTitle}
            </p>
            <p className="mt-1 text-xs sm:text-sm text-emerald-700 dark:text-emerald-300">
              {t.aiPerfectDesc}
            </p>
          </div>
        ) : (
          <div className="space-y-4">
            {/* Clickable Wrong Numbers / Questions Grid (Always visible immediately!) */}
            <div>
              <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-1 mb-3">
                <h3 className="font-display text-sm sm:text-base font-extrabold text-slate-900 dark:text-white">
                  {t.aiWrongListTitle} ({wrongAttempts.length})
                </h3>
                <p className="text-xs text-slate-500 dark:text-slate-400">
                  {t.aiWrongListHint}
                </p>
              </div>

              <div className="grid grid-cols-1 sm:grid-cols-2 gap-2.5">
                {wrongAttempts.map((item, idx) => {
                  const isActive = selectedWrongIdx === idx;
                  return (
                    <button
                      key={`${item.questionId}_${idx}`}
                      type="button"
                      onClick={() => void handleSelectMistake(idx)}
                      className={`group flex items-start gap-3 rounded-2xl border-2 p-3 sm:p-3.5 text-left transition-all cursor-pointer ${
                        isActive
                          ? 'border-blue-500 bg-blue-50/80 dark:bg-blue-950/40 shadow-sm'
                          : 'border-slate-200 dark:border-slate-800 bg-slate-50/70 dark:bg-slate-950/50 hover:border-blue-400 dark:hover:border-blue-600'
                      }`}
                    >
                      <span
                        className={`flex h-8 w-8 shrink-0 items-center justify-center rounded-xl font-mono text-xs font-extrabold tabular-nums ${
                          isActive
                            ? 'bg-blue-600 text-white'
                            : 'bg-red-500/15 text-red-600 dark:text-red-400'
                        }`}
                      >
                        #{idx + 1}
                      </span>

                      <div className="min-w-0 flex-1 space-y-1.5">
                        <p className="font-display text-xs sm:text-sm font-bold text-slate-900 dark:text-white line-clamp-2 leading-snug">
                          {item.question}
                        </p>

                        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-[11px] font-semibold">
                          <span className="text-red-600 dark:text-red-400">
                            ✕ {item.yourAnswer}
                          </span>
                          <span className="text-emerald-600 dark:text-emerald-400">
                            ✓ {item.correctAnswer}
                          </span>
                        </div>
                      </div>

                      <span
                        className={`inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-bold shrink-0 transition-colors ${
                          isActive
                            ? 'bg-blue-600 text-white'
                            : 'bg-white dark:bg-slate-900 text-blue-600 dark:text-blue-400 border border-slate-200 dark:border-slate-700 group-hover:border-blue-400'
                        }`}
                      >
                        <Sparkles className="h-3 w-3" />
                        <span>{t.aiExplainThisBtn}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Active Chalkboard Lesson Pane (Opens when user clicks a wrong question card) */}
            {selectedWrongIdx !== null && (
              <div className="pt-2 border-t border-slate-200 dark:border-slate-800">
                {lessonLoading && (
                  <div className="rounded-2xl border border-slate-800 bg-[#080E1C] p-8 flex flex-col items-center justify-center text-center gap-3">
                    <Loader2 className="h-8 w-8 animate-spin text-sky-400" />
                    <p className="text-xs sm:text-sm font-semibold text-slate-300">
                      {t.aiLoadingBoard}
                    </p>
                  </div>
                )}

                {!lessonLoading && lessonError && (
                  <div className="rounded-2xl border border-red-200 dark:border-red-900/60 bg-red-50 dark:bg-red-950/30 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
                    <div className="flex items-start gap-2.5 text-sm text-red-800 dark:text-red-200">
                      <AlertCircle className="h-5 w-5 shrink-0 text-red-600 dark:text-red-400 mt-0.5" />
                      <span>{lessonError}</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => void handleSelectMistake(selectedWrongIdx, true)}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-red-600 px-4 py-2 text-xs font-bold text-white hover:bg-red-700 cursor-pointer shrink-0"
                    >
                      <RefreshCw className="h-3.5 w-3.5" />
                      <span>{t.aiRetryBtn}</span>
                    </button>
                  </div>
                )}

                {!lessonLoading && activeLesson && (
                  <ErrorBoundary
                    resetKey={`${selectedWrongIdx}_${activeLesson.boardHeading}`}
                    retryLabel={t.aiRetryBtn}
                    onReset={() => void handleSelectMistake(selectedWrongIdx, true)}
                  >
                    <AiChalkboardCanvas
                      lesson={activeLesson}
                      isSpeaking={speakingId === activeLessonClipId}
                      isAudioLoading={audioLoadingId === activeLessonClipId}
                      audioProgress={audioProgress}
                      audioError={audioError}
                      labels={{
                        modeDraw: t.aiModeDraw,
                        modeWritten: t.aiModeWritten,
                        playVoice: t.aiPlayVoice,
                        pauseVoice: t.aiPauseVoice,
                        replayDraw: t.aiReplayDraw,
                        stepLabel: t.aiStepLabel,
                        yourAnswer: t.aiYourAnswerLabel,
                        correctAnswer: t.aiCorrectAnswerLabel,
                        ruleTip: t.aiRuleTipLabel,
                      }}
                      onToggleVoice={() =>
                        void handlePlayVoice(activeLessonClipId, activeLesson.spokenScript)
                      }
                    />
                  </ErrorBoundary>
                )}
              </div>
            )}
          </div>
        )}

        {/* Follow-up Chat Messages */}
        {chatMessages.length > 0 && (
          <div className="space-y-3 pt-2 border-t border-slate-200 dark:border-slate-800">
            {chatMessages.map((msg) => (
              <div
                key={msg.id}
                className={`flex flex-col ${
                  msg.role === 'user' ? 'items-end' : 'items-start'
                }`}
              >
                <div
                  className={`max-w-[90%] rounded-2xl px-4 py-3 text-sm ${
                    msg.role === 'user'
                      ? 'bg-blue-600 text-white font-medium'
                      : 'bg-slate-100 dark:bg-slate-800 text-slate-800 dark:text-slate-100 space-y-2.5'
                  }`}
                >
                  <p className="leading-relaxed">{msg.text}</p>
                  {msg.role === 'assistant' && msg.spokenText && (
                    <button
                      type="button"
                      onClick={() => void handlePlayVoice(msg.id, msg.spokenText!)}
                      className="inline-flex items-center gap-1.5 text-xs font-bold text-blue-600 dark:text-blue-400 hover:underline cursor-pointer"
                    >
                      <Volume2 className="h-3.5 w-3.5" />
                      <span>
                        {speakingId === msg.id ? t.aiPauseVoice : t.aiPlayVoice}
                      </span>
                    </button>
                  )}
                  {msg.diagram && (
                    <ErrorBoundary resetKey={msg.id} retryLabel={t.aiRetryBtn}>
                      <AiVisualBoard diagram={msg.diagram} replayLabel={t.aiReplayDraw} />
                    </ErrorBoundary>
                  )}
                </div>
              </div>
            ))}
          </div>
        )}

        {/* Bottom Chat Input Bar */}
        <form
          onSubmit={handleChatSubmit}
          className="flex items-center gap-2 rounded-2xl border border-slate-200 dark:border-slate-700 bg-slate-50 dark:bg-slate-950 p-1.5 pl-4 shadow-xs focus-within:border-blue-500 transition-colors"
        >
          <input
            type="text"
            value={chatInput}
            onChange={(e) => setChatInput(e.target.value)}
            placeholder={t.aiAskPlaceholder}
            className="flex-1 min-w-0 bg-transparent text-sm text-slate-900 dark:text-white placeholder:text-slate-400 focus:outline-none"
          />
          <button
            type="submit"
            disabled={!chatInput.trim() || chatLoading}
            aria-label={t.aiSendBtn}
            className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-slate-900 dark:bg-blue-600 text-white hover:brightness-110 disabled:opacity-40 cursor-pointer disabled:cursor-not-allowed transition-all"
          >
            {chatLoading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <ArrowUp className="h-4 w-4" />
            )}
          </button>
        </form>
      </div>
    </section>
  );
}
