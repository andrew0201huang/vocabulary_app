import React, { useState, useEffect, useRef, useCallback, useMemo } from 'react';
import { Volume2, HelpCircle, SkipForward, ArrowLeft, CheckCircle2, XCircle, RotateCcw, Headphones, Eye, FileText, Sparkles, Loader2 } from 'lucide-react';
import { WordItem, RoundConfig, WordTestResult, RoundSummary, AppSettings, InputMode } from '../../types/vocabulary';
import { calculateSpacedRepetition, getSpeedCategory, isWordDueForReview } from '../../services/spacedRepetition';
import { useSpeech } from '../../hooks/useSpeech';
import { useAudioFx } from '../../hooks/useAudioFx';
import { SpeedGauge } from './SpeedGauge';
import { KeyboardInput, KeyboardInputHandle } from './KeyboardInput';
import { HandwritingInput } from './HandwritingInput';
import { VoiceInput } from './VoiceInput';
import { WhisperVoiceInput } from './WhisperVoiceInput';
import { normalizeWord } from '../../utils/textUtils';
import { dbg } from '../../utils/debugLogger';
import { seededOrder } from '../../services/shareService';
import { ensureExampleSentences, hasUsableExample, maskWordInSentence } from '../../services/exampleSentenceService';

interface TestingViewProps {
  config: RoundConfig;
  allWords: WordItem[];
  settings: AppSettings;
  onFinishRound: (summary: RoundSummary, updatedWords: WordItem[]) => void;
  onWordsEnriched?: (enriched: Map<string, { exampleEn: string; exampleZh: string }>) => void;
  onExit: () => void;
}

interface TestQueueItem {
  word: WordItem;
  isRetry: boolean;
  attemptNumber: number;
}

export const TestingView: React.FC<TestingViewProps> = ({
  config,
  allWords,
  settings,
  onFinishRound,
  onWordsEnriched,
  onExit,
}) => {
  // Keep latest allWords/settings/callback in refs so enriching words won't restart the round
  const allWordsRef = useRef<WordItem[]>(allWords);
  allWordsRef.current = allWords;
  const settingsRef = useRef<AppSettings>(settings);
  settingsRef.current = settings;
  const onWordsEnrichedRef = useRef(onWordsEnriched);
  onWordsEnrichedRef.current = onWordsEnriched;

  // Test queue: contains initial words plus dynamically appended struggling words
  const [queue, setQueue] = useState<TestQueueItem[]>([]);
  const [currentIndex, setCurrentIndex] = useState<number>(0);
  const [totalInitialCount, setTotalInitialCount] = useState<number>(0);
  const [results, setResults] = useState<WordTestResult[]>([]);
  const [updatedWordsMap, setUpdatedWordsMap] = useState<Map<string, WordItem>>(new Map());

  // Cloze example preparation state
  const [isPreparingExamples, setIsPreparingExamples] = useState<boolean>(false);
  const [prepareProgress, setPrepareProgress] = useState<{ done: number; total: number; stage: 'ai' | 'search' | 'translate' }>({
    done: 0,
    total: 0,
    stage: 'search',
  });
  const prepareAbortRef = useRef<AbortController | null>(null);

  // Input method state (can be switched on the fly)
  const [currentInputMode, setCurrentInputMode] = useState<InputMode>(config.inputMode);

  // Timing state (high precision)
  const [elapsedMs, setElapsedMs] = useState<number>(0);
  const startTimeRef = useRef<number>(0);
  const timerAnimationRef = useRef<number | null>(null);

  // Feedback state between words
  const [feedback, setFeedback] = useState<{
    show: boolean;
    isCorrect: boolean;
    timeMs: number;
    targetWord: string;
    translation: string;
    exampleEn?: string;
    exampleZh?: string;
    speedLabel: string;
    speedRating: string;
    isRetryQueued: boolean;
  } | null>(null);

  const [showHint, setShowHint] = useState<boolean>(false);
  const [isInputError, setIsInputError] = useState<boolean>(false);
  const [forceShowChinese, setForceShowChinese] = useState<boolean>(false);

  // iOS play dialog state: null = hidden, 'unlocking' | 'speaking' | 'done'
  const [playDialogStep, setPlayDialogStep] = useState<'unlocking' | 'speaking' | 'done' | null>(null);

  const roundStartedAtRef = useRef<string>(new Date().toISOString());
  const keyboardInputRef = useRef<KeyboardInputHandle>(null);

  const { speak, isSpeaking } = useSpeech(settings);
  const { playCorrect, playWrong, playFanfare } = useAudioFx(settings);

  // Initialize test queue based on config (only re-runs when config changes)
  useEffect(() => {
    let cancelled = false;
    const abortController = new AbortController();
    prepareAbortRef.current = abortController;

    const initRound = async () => {
      const sourceWords = allWordsRef.current;
      let candidateWords = [...sourceWords];

      // wordIds takes priority — use exactly these words regardless of filterMode
      if (config.wordIds && config.wordIds.length > 0) {
        const idSet = new Set(config.wordIds);
        candidateWords = candidateWords.filter(w => idSet.has(w.id));
      } else if (config.filterMode === 'due') {
        candidateWords = candidateWords.filter(w => {
          if (!w.nextReviewAt) return true;
          return Date.now() >= new Date(w.nextReviewAt).getTime();
        });
        if (candidateWords.length === 0) candidateWords = [...sourceWords];
      } else if (config.filterMode === 'struggling') {
        candidateWords = candidateWords.filter(w => w.familiarity === 'struggling');
        if (candidateWords.length === 0) candidateWords = [...sourceWords];
      } else if (config.filterMode === 'new') {
        candidateWords = candidateWords.filter(w => w.familiarity === 'new');
        if (candidateWords.length === 0) candidateWords = [...sourceWords];
      } else if (config.filterMode === 'elementary') {
        candidateWords = candidateWords.filter(w => w.tags.includes('國小必備'));
      } else if (config.filterMode === 'junior_high') {
        candidateWords = candidateWords.filter(w => w.tags.includes('國中核心'));
      } else if (config.filterMode === 'custom_tag' && config.customTag) {
        candidateWords = candidateWords.filter(w => w.tags.includes(config.customTag!));
      }

      // Prioritized Intelligent Sampling:
      const dueList = candidateWords.filter(w => isWordDueForReview(w)).sort(() => Math.random() - 0.5);
      const dueIds = new Set(dueList.map(w => w.id));

      const strugglingList = candidateWords
        .filter(w => w.familiarity === 'struggling' && !dueIds.has(w.id))
        .sort(() => Math.random() - 0.5);
      const strugglingIds = new Set(strugglingList.map(w => w.id));

      const newList = candidateWords
        .filter(w => w.familiarity === 'new' && !dueIds.has(w.id) && !strugglingIds.has(w.id))
        .sort(() => Math.random() - 0.5);
      const newIds = new Set(newList.map(w => w.id));

      const learningList = candidateWords
        .filter(w => w.familiarity === 'learning' && !dueIds.has(w.id) && !strugglingIds.has(w.id) && !newIds.has(w.id))
        .sort(() => Math.random() - 0.5);
      const learningIds = new Set(learningList.map(w => w.id));

      const familiarList = candidateWords
        .filter(w => !dueIds.has(w.id) && !strugglingIds.has(w.id) && !newIds.has(w.id) && !learningIds.has(w.id))
        .sort(() => Math.random() - 0.5);

      const prioritizedCandidates = [
        ...dueList,
        ...strugglingList,
        ...newList,
        ...learningList,
        ...familiarList,
      ];

      const ordered = config.seed !== undefined
        ? seededOrder(candidateWords, config.seed)
        : prioritizedCandidates;

      let selected = ordered.slice(0, Math.min(ordered.length, config.wordCount));

      // In cloze mode, automatically search/generate missing short example sentences before starting
      if (config.questionMode === 'cloze') {
        const needsWork = selected.filter(
          w => !hasUsableExample(w) || !w.exampleZh?.trim()
        );
        if (needsWork.length > 0) {
          setIsPreparingExamples(true);
          setPrepareProgress({ done: 0, total: needsWork.length, stage: 'search' });
          try {
            const enriched = await ensureExampleSentences(selected, settingsRef.current, {
              signal: abortController.signal,
              onProgress: (done, total, stage) => {
                if (!cancelled) {
                  setPrepareProgress({ done, total, stage });
                }
              },
            });

            if (enriched.size > 0) {
              selected = selected.map(w => {
                const patch = enriched.get(w.id);
                if (!patch) return w;
                return {
                  ...w,
                  exampleEn: patch.exampleEn || w.exampleEn,
                  exampleZh: patch.exampleZh || w.exampleZh,
                };
              });
              onWordsEnrichedRef.current?.(enriched);
            }
          } catch {
            // graceful fallback to standard prompt for words without examples
          } finally {
            if (!cancelled) {
              setIsPreparingExamples(false);
            }
          }
        }
      }

      if (cancelled) return;

      const initialQueue: TestQueueItem[] = selected.map(word => ({
        word,
        isRetry: false,
        attemptNumber: 1,
      }));

      setQueue(initialQueue);
      setTotalInitialCount(initialQueue.length);
      setCurrentIndex(0);
      roundStartedAtRef.current = new Date().toISOString();
    };

    initRound();

    return () => {
      cancelled = true;
      abortController.abort();
    };
  }, [config]);

  const currentItem = queue[currentIndex];
  const currentWord = currentItem?.word;

  const isClozeMode = config.questionMode === 'cloze';
  const clozeMask = useMemo(() => {
    if (!isClozeMode || !currentWord?.exampleEn) return null;
    return maskWordInSentence(currentWord.exampleEn, currentWord.word);
  }, [isClozeMode, currentWord?.exampleEn, currentWord?.word]);
  const activeCloze = Boolean(isClozeMode && clozeMask && currentWord?.exampleEn);
  const audioTextToSpeak = activeCloze && currentWord?.exampleEn ? currentWord.exampleEn : (currentWord?.word || '');

  // Stopwatch timer ticker using requestAnimationFrame for smooth millisecond updates
  const startStopwatch = useCallback(() => {
    startTimeRef.current = performance.now();

    const updateTimer = () => {
      const current = performance.now();
      setElapsedMs(Math.round(current - startTimeRef.current));
      timerAnimationRef.current = requestAnimationFrame(updateTimer);
    };

    if (timerAnimationRef.current) {
      cancelAnimationFrame(timerAnimationRef.current);
    }
    timerAnimationRef.current = requestAnimationFrame(updateTimer);
  }, []);

  const stopStopwatch = useCallback((): number => {
    if (timerAnimationRef.current) {
      cancelAnimationFrame(timerAnimationRef.current);
      timerAnimationRef.current = null;
    }
    const finalElapsed = Math.round(performance.now() - startTimeRef.current);
    setElapsedMs(finalElapsed);
    return finalElapsed;
  }, []);

  // When new word comes up in queue
  useEffect(() => {
    if (!currentWord) return;

    setShowHint(false);
    setIsInputError(false);
    setForceShowChinese(false);
    setFeedback(null);
    setElapsedMs(0);

    // Auto play audio pronunciation if configured (full sentence in cloze mode, single word in standard mode).
    // iOS audio was unlocked in handleStartRound() (user-gesture), so this works.
    if (config.autoPlayAudio && audioTextToSpeak) {
      dbg.info('Auto-playing prompt', audioTextToSpeak);
      speak(audioTextToSpeak);
    }

    // Start precision timer
    startStopwatch();

    return () => {
      if (timerAnimationRef.current) {
        cancelAnimationFrame(timerAnimationRef.current);
      }
    };
  }, [currentIndex, currentWord, config.autoPlayAudio, audioTextToSpeak, speak, startStopwatch]);

  // Handle Hotkeys (Space for Audio, Esc for Skip, Ctrl+H for Hint)
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (feedback?.show) return;

      if (e.code === 'Space' && (e.target as HTMLElement).tagName !== 'INPUT' && (e.target as HTMLElement).tagName !== 'TEXTAREA') {
        e.preventDefault();
        if (audioTextToSpeak) speak(audioTextToSpeak);
      } else if (e.key === 'Escape') {
        e.preventDefault();
        handleSkip();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 'h') {
        e.preventDefault();
        setShowHint(true);
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => window.removeEventListener('keydown', handleKeyDown);
  }, [currentWord, audioTextToSpeak, feedback, speak]);

  // Process submission
  const handleAnswerSubmit = (isCorrect: boolean, userTyped?: string) => {
    if (!currentWord || feedback?.show) return;

    const timeSpentMs = stopStopwatch();
    const speedCat = getSpeedCategory(timeSpentMs, settings);

    // SM-2 Spaced repetition & familiarity calculation
    const baseWord = updatedWordsMap.get(currentWord.id) || currentWord;
    const sm2Result = calculateSpacedRepetition(baseWord, isCorrect, timeSpentMs, settings);

    // Sound effect
    if (isCorrect) {
      playCorrect(speedCat.rating === 'lightning' ? 'fast' : speedCat.rating === 'good' ? 'normal' : 'slow');
    } else {
      playWrong();
      setIsInputError(true);
    }

    // Determine if dynamic review queue should re-append this word
    const isSlow = timeSpentMs > settings.speedThresholds.slowMs;
    const shouldRequeue = !isCorrect || isSlow;

    if (shouldRequeue) {
      setQueue(prev => [
        ...prev,
        {
          word: sm2Result.updatedWord,
          isRetry: true,
          attemptNumber: currentItem.attemptNumber + 1,
        },
      ]);
    }

    // Save updated word in map
    setUpdatedWordsMap(prev => {
      const next = new Map(prev);
      next.set(currentWord.id, sm2Result.updatedWord);
      return next;
    });

    // Record test result
    const testResult: WordTestResult = {
      wordId: currentWord.id,
      word: currentWord.word,
      translation: currentWord.translation,
      isCorrect,
      responseTimeMs: timeSpentMs,
      inputMethod: currentInputMode,
      userTyped,
      previousFamiliarity: sm2Result.previousFamiliarity,
      newFamiliarity: sm2Result.newFamiliarity,
      isRetry: currentItem.isRetry,
      timestamp: new Date().toISOString(),
    };

    setResults(prev => [...prev, testResult]);

    // Show instant feedback card
    setFeedback({
      show: true,
      isCorrect,
      timeMs: timeSpentMs,
      targetWord: currentWord.word,
      translation: currentWord.translation,
      exampleEn: currentWord.exampleEn,
      exampleZh: currentWord.exampleZh,
      speedLabel: speedCat.label,
      speedRating: speedCat.rating,
      isRetryQueued: shouldRequeue,
    });

    // Delay before transitioning to next question
    const delayTime = isCorrect ? (speedCat.rating === 'lightning' ? 900 : 1200) : 2200;

    setTimeout(() => {
      advanceToNextQuestion();
    }, delayTime);
  };

  const handleKeyboardSubmit = (typed: string) => {
    const isCorrect = normalizeWord(typed) === normalizeWord(currentWord.word);
    handleAnswerSubmit(isCorrect, typed);
  };

  const handleHandwritingGrade = (isCorrect: boolean) => {
    handleAnswerSubmit(isCorrect, '[手寫評分]');
  };

  const handleVoiceSubmit = (spelled: string) => {
    const isCorrect = normalizeWord(spelled) === normalizeWord(currentWord.word);
    handleAnswerSubmit(isCorrect, spelled);
  };

  const handleSkip = () => {
    handleAnswerSubmit(false, '[跳過/放棄]');
  };

  const advanceToNextQuestion = () => {
    if (currentIndex + 1 < queue.length) {
      setCurrentIndex(prev => prev + 1);
    } else {
      // Round Complete!
      finishRound();
    }
  };

  const finishRound = () => {
    if (timerAnimationRef.current) {
      cancelAnimationFrame(timerAnimationRef.current);
    }

    playFanfare();

    const endedAt = new Date().toISOString();
    const totalTested = results.length;
    const correctCount = results.filter(r => r.isCorrect).length;
    const accuracyRate = totalTested > 0 ? Math.round((correctCount / totalTested) * 100) : 0;
    
    let totalTime = 0;
    let fastestTime: number | null = null;
    const uniqueWordIds = new Set<string>();
    const strugglingIds = new Set<string>();
    const masteredIds = new Set<string>();

    results.forEach(r => {
      uniqueWordIds.add(r.wordId);
      totalTime += r.responseTimeMs;
      if (r.isCorrect) {
        if (fastestTime === null || r.responseTimeMs < fastestTime) {
          fastestTime = r.responseTimeMs;
        }
      }
      if (!r.isCorrect || r.responseTimeMs > settings.speedThresholds.slowMs) {
        strugglingIds.add(r.wordId);
      }
      if (r.newFamiliarity === 'mastered') {
        masteredIds.add(r.wordId);
      }
    });

    const averageTimeMs = totalTested > 0 ? Math.round(totalTime / totalTested) : 0;

    const summary: RoundSummary = {
      id: 'round_' + Date.now().toString(36) + '_' + Math.random().toString(36).substring(2, 7),
      startedAt: roundStartedAtRef.current,
      endedAt,
      totalTested,
      totalUniqueWords: uniqueWordIds.size,
      correctCount,
      accuracyRate,
      averageTimeMs,
      fastestTimeMs: fastestTime,
      results,
      strugglingWordIds: Array.from(strugglingIds),
      masteredWordIds: Array.from(masteredIds),
    };

    onFinishRound(summary, Array.from(updatedWordsMap.values()));
  };

  if (isPreparingExamples) {
    const pct = prepareProgress.total > 0
      ? Math.round((prepareProgress.done / prepareProgress.total) * 100)
      : 0;
    const stageText =
      prepareProgress.stage === 'ai'
        ? '✨ AI 正在為缺少例句的單字生成原形短例句...'
        : prepareProgress.stage === 'translate'
        ? '🌐 正在補齊例句中文翻譯...'
        : '🔍 正在從免費語料庫搜尋短例句...';

    return (
      <div className="w-full max-w-md mx-auto flex flex-col items-center justify-center gap-4 px-4 py-16 text-center animate-fade-in">
        <div className="w-14 h-14 rounded-2xl bg-emerald-50 border border-emerald-200 flex items-center justify-center text-emerald-600 shadow-sm">
          <Loader2 className="w-7 h-7 animate-spin" />
        </div>
        <h3 className="text-lg font-bold text-slate-900">正在準備例句填空題目</h3>
        <p className="text-xs text-slate-500">{stageText}</p>
        <div className="w-full h-2.5 bg-slate-100 rounded-full overflow-hidden border border-slate-200">
          <div
            className="h-full bg-emerald-500 transition-all duration-300"
            style={{ width: `${Math.max(8, pct)}%` }}
          />
        </div>
        <div className="text-xs font-mono text-slate-500">
          已完成 {prepareProgress.done} / {prepareProgress.total} 個單字（完成後會自動快取至字庫）
        </div>
        <div className="flex items-center gap-2 pt-2">
          <button
            type="button"
            onClick={() => prepareAbortRef.current?.abort()}
            className="px-4 py-2 rounded-xl border border-slate-200 bg-white hover:bg-slate-50 text-xs font-semibold text-slate-700"
          >
            跳過補齊，直接開始
          </button>
          <button
            type="button"
            onClick={() => {
              prepareAbortRef.current?.abort();
              onExit();
            }}
            className="px-3 py-2 rounded-xl text-xs text-slate-400 hover:text-slate-600"
          >
            取消
          </button>
        </div>
      </div>
    );
  }

  if (!currentWord) {
    return (
      <div className="flex items-center justify-center p-12 text-slate-500">
        正在準備測驗題目...
      </div>
    );
  }

  // Progress calculations
  const progressPercent = Math.min(100, Math.round(((currentIndex) / Math.max(1, queue.length)) * 100));

  return (
    <div className="w-full max-w-2xl mx-auto flex flex-col gap-5 px-4 py-3 sm:py-6">
      {/* Top Navigation & Status Bar */}
      <div className="flex items-center justify-between gap-4">
        <button
          onClick={onExit}
          className="flex items-center gap-1.5 px-3 py-1.5 rounded-xl bg-white border border-slate-200 text-slate-500 hover:text-indigo-900 text-xs font-semibold transition-colors"
        >
          <ArrowLeft className="w-4 h-4" />
          <span>退出回合</span>
        </button>

        {/* Dynamic Queue Badge */}
        <div className="flex items-center gap-2">
          {currentItem.isRetry && (
            <span className="px-2.5 py-0.5 rounded-full bg-amber-500/20 border border-amber-500/40 text-amber-300 text-xs font-bold flex items-center gap-1 animate-pulse">
              <RotateCcw className="w-3 h-3" />
              <span>複習重測中</span>
            </span>
          )}

          <div className="px-3 py-1 rounded-xl bg-white border border-slate-200 text-xs font-bold text-slate-700">
            第 <span className="text-indigo-600 font-mono text-sm">{currentIndex + 1}</span> / {queue.length} 題
            {queue.length > totalInitialCount && (
              <span className="text-amber-400/90 text-[11px] ml-1.5">
                (含複習 +{queue.length - totalInitialCount})
              </span>
            )}
          </div>
        </div>
      </div>

      {/* Round Progress Bar */}
      <div className="w-full h-2 bg-slate-100 rounded-full overflow-hidden border border-slate-200 shadow-inner">
        <div
          className="h-full bg-gradient-to-r from-indigo-500 to-cyan-400 transition-all duration-300"
          style={{ width: `${progressPercent}%` }}
        />
      </div>

      {/* Speed Gauge & Stopwatch */}
      <div className="p-4 rounded-2xl bg-white border border-slate-200 shadow-lg">
        <SpeedGauge elapsedMs={elapsedMs} settings={settings} />
      </div>

      {/* Main Prompt Card */}
      <div className="relative p-6 sm:p-8 rounded-3xl bg-white border border-slate-200 shadow-xl flex flex-col items-center text-center gap-3">
        {/* Category Tags */}
        <div className="flex flex-wrap items-center justify-center gap-1.5">
          {activeCloze && (
            <span className="px-2 py-0.5 rounded-md bg-emerald-50 text-emerald-700 border border-emerald-200 text-xs font-semibold flex items-center gap-1">
              <FileText className="w-3 h-3" />
              例句填空
            </span>
          )}
          {currentWord.pos && (
            <span className="px-2 py-0.5 rounded-md bg-indigo-500/20 text-indigo-600 text-xs font-mono font-semibold">
              {currentWord.pos}
            </span>
          )}
          {(currentWord.tags || []).slice(0, 2).map((tag, idx) => (
            <span key={idx} className="px-2 py-0.5 rounded-md bg-slate-100 text-slate-500 text-xs">
              {tag}
            </span>
          ))}
        </div>

        {/* Visual Prompt: Cloze Example Sentence OR Standard Chinese Translation / Listening Delay */}
        {(() => {
          const chineseDelaySec = config.chineseDelaySeconds ?? Math.round(settings.speedThresholds.slowMs / 1000) ?? 10;
          const delayRemainingSec = Math.max(0, Math.ceil(chineseDelaySec - elapsedMs / 1000));
          const isChineseRevealed = forceShowChinese || delayRemainingSec === 0 || chineseDelaySec === 0;

          if (activeCloze && clozeMask) {
            return (
              <div className="flex flex-col items-center gap-2.5 my-1 w-full">
                {/* Masked English Example Sentence */}
                <div className="text-xl sm:text-2xl font-bold text-slate-900 leading-relaxed px-2 break-words">
                  <span>{clozeMask.before}</span>
                  <span className="inline-flex items-baseline mx-1">
                    <span className="inline-block min-w-[4.5rem] px-2.5 py-0.5 border-b-2 border-indigo-500 bg-indigo-50 text-indigo-600 rounded-t-md font-mono text-base sm:text-lg tracking-wider">
                      {showHint
                        ? `${currentWord.word[0]}${'_'.repeat(Math.max(1, currentWord.word.length - 1))}`
                        : `${currentWord.word.length} 字母`}
                    </span>
                    {clozeMask.suffixHint && (
                      <span className="font-mono font-bold text-slate-700 ml-0.5">
                        {clozeMask.suffixHint}
                      </span>
                    )}
                  </span>
                  <span>{clozeMask.after}</span>
                </div>

                {!clozeMask.isExactBaseForm && (
                  <div className="text-[11px] px-2.5 py-0.5 rounded-full bg-amber-50 border border-amber-200 text-amber-700 font-medium">
                    請填入目標單字原形（{currentWord.word.length} 字母）
                  </div>
                )}

                {/* Sentence Chinese Translation (with listening delay support) */}
                {isChineseRevealed ? (
                  <div className="flex flex-col items-center gap-1 animate-fade-in">
                    {currentWord.exampleZh && (
                      <div className="text-sm sm:text-base font-medium text-slate-600">
                        {currentWord.exampleZh}
                      </div>
                    )}
                    <div className="text-xs text-indigo-600 font-semibold bg-indigo-50 px-2.5 py-0.5 rounded-full">
                      目標詞義：{currentWord.translation}
                    </div>
                  </div>
                ) : (
                  <div className="flex flex-col items-center gap-1 text-xs text-slate-500">
                    <div className="flex items-center gap-1.5">
                      <Headphones className="w-3.5 h-3.5 text-emerald-600 animate-pulse" />
                      <span>聽整句填空挑戰中・{delayRemainingSec}s 後顯示中文翻譯</span>
                    </div>
                    <button
                      type="button"
                      onClick={() => setForceShowChinese(true)}
                      className="text-[11px] text-slate-500 hover:text-indigo-600 underline flex items-center gap-1 transition-colors"
                    >
                      <Eye className="w-3.5 h-3.5" />
                      <span>提前顯示中文翻譯</span>
                    </button>
                  </div>
                )}
              </div>
            );
          }

          if (isChineseRevealed) {
            return (
              <div className="text-2xl sm:text-4xl font-extrabold text-slate-900 tracking-wide my-1 transition-all duration-300 animate-fade-in">
                {currentWord.translation}
              </div>
            );
          }

          return (
            <div className="flex flex-col items-center justify-center p-3.5 rounded-2xl bg-indigo-50 border border-indigo-200 text-center gap-1.5 my-1 w-full max-w-sm">
              <div className="flex items-center gap-2 text-indigo-600 font-bold text-sm">
                <Headphones className="w-4 h-4 text-indigo-500 animate-pulse" />
                <span>聽音拼寫挑戰中...</span>
                <span className="font-mono bg-indigo-900/80 px-2 py-0.5 rounded-lg border border-indigo-400/40 text-indigo-700 text-xs">
                  {delayRemainingSec}s
                </span>
              </div>
              <div className="text-[11px] text-slate-500">
                前 {chineseDelaySec} 秒聽音拼寫，倒數結束後自動顯示中文釋義
              </div>
              <button
                type="button"
                onClick={() => setForceShowChinese(true)}
                className="text-[11px] text-slate-500 hover:text-indigo-600 underline mt-0.5 flex items-center gap-1 transition-colors"
              >
                <Eye className="w-3.5 h-3.5" />
                <span>提前顯示中文釋義</span>
              </button>
            </div>
          );
        })()}

        {/* Play Dialog (shows speaking progress + auto-closes) */}
        {playDialogStep !== null && (
          <div className="fixed inset-0 z-[9999] flex items-center justify-center bg-black/60 backdrop-blur-sm"
            onClick={() => setPlayDialogStep(null)}>
            <div className="bg-white border border-slate-300 rounded-2xl px-8 py-6 flex flex-col items-center gap-4 shadow-2xl mx-4 min-w-[240px] max-w-md"
              onClick={e => e.stopPropagation()}>
              {(playDialogStep === 'unlocking' || playDialogStep === 'speaking') && (
                <>
                  <Volume2 className="w-8 h-8 text-indigo-600 animate-pulse" />
                  <div className="text-sm font-bold text-indigo-600 text-center">
                    {activeCloze && clozeMask ? (
                      <span>正在朗讀整句：<span className="text-slate-800 font-normal block mt-1">{clozeMask.maskedSentence}</span></span>
                    ) : (
                      <span>正在播放發音...</span>
                    )}
                  </div>
                  <div className="flex gap-0.5 items-center h-6">
                    {[4,7,5,8,3,6,4].map((h, i) => (
                      <div key={i} className="w-1.5 rounded-full bg-indigo-400 animate-pulse"
                        style={{ height: `${h * 3}px`, animationDelay: `${i * 80}ms` }} />
                    ))}
                  </div>
                  <div className="text-xs text-slate-500">播放完畢後自動跳至輸入格</div>
                </>
              )}
              {playDialogStep === 'done' && (
                <>
                  <CheckCircle2 className="w-8 h-8 text-emerald-400" />
                  <div className="text-sm font-bold text-emerald-300">播放完畢</div>
                </>
              )}
            </div>
          </div>
        )}

        {/* Audio Pronunciation Button */}
        <div className="flex flex-wrap items-center justify-center gap-2 mt-1">
          <button
            onClick={async () => {
              dbg.info('Play button tapped', audioTextToSpeak);
              setPlayDialogStep('speaking');
              await speak(audioTextToSpeak);
              dbg.ok('speak() resolved');
              setPlayDialogStep('done');
              setTimeout(() => {
                setPlayDialogStep(null);
                keyboardInputRef.current?.focus();
              }, 600);
            }}
            disabled={isSpeaking}
            className="flex items-center gap-2 px-4 py-2 rounded-full bg-indigo-50 hover:bg-indigo-100 border border-indigo-200 text-indigo-600 hover:text-indigo-900 text-xs font-bold transition-all transform active:scale-95"
            title={activeCloze ? '朗讀整句例句 (快速鍵：空白鍵)' : '播放發音 (快速鍵：空白鍵)'}
          >
            <Volume2 className={`w-4 h-4 ${isSpeaking ? 'animate-bounce text-indigo-600' : ''}`} />
            <span>{isSpeaking ? '播放中...' : activeCloze ? '朗讀整句 (Space)' : '聆聽發音 (Space)'}</span>
          </button>

          {activeCloze && (
            <button
              type="button"
              onClick={async () => {
                await speak(currentWord.word);
                keyboardInputRef.current?.focus();
              }}
              disabled={isSpeaking}
              className="flex items-center gap-1 px-3 py-2 rounded-full bg-slate-50 hover:bg-slate-100 border border-slate-200 text-slate-600 text-xs font-medium transition-all active:scale-95"
              title="單獨聆聽目標單字發音"
            >
              <Sparkles className="w-3.5 h-3.5 text-amber-500" />
              <span>只聽單字</span>
            </button>
          )}
        </div>

        {/* Phonetic Hint / Example Prompt */}
        {config.showPhoneticHint && currentWord.phonetic && (
          <div className="text-xs font-mono text-slate-500 bg-slate-100 px-3 py-1 rounded-lg">
            音標：{currentWord.phonetic}
          </div>
        )}

        {!activeCloze && showHint && currentWord.exampleZh && (
          <div className="text-xs text-amber-700 bg-amber-50 border border-amber-200 px-3.5 py-1.5 rounded-xl animate-fade-in mt-1">
            提示例句：{currentWord.exampleZh}
          </div>
        )}

        {/* Instant Result Feedback Overlay Banner */}
        {feedback?.show && (
          <div
            className={`absolute inset-0 rounded-3xl backdrop-blur-md z-30 flex flex-col items-center justify-center p-6 animate-pop ${
              feedback.isCorrect
                ? 'bg-white border-2 border-emerald-500/50'
                : 'bg-white border-2 border-rose-500/50'
            }`}
          >
            {feedback.isCorrect ? (
              <div className="flex flex-col items-center gap-2 text-center">
                <CheckCircle2 className="w-12 h-12 text-emerald-500 animate-bounce" />
                <span className="text-3xl font-extrabold text-slate-900 font-mono tracking-wider">
                  {feedback.targetWord}
                </span>
                {feedback.exampleEn && (
                  <div className="text-xs sm:text-sm text-slate-700 max-w-md px-3 py-1.5 rounded-xl bg-emerald-50/70 border border-emerald-200">
                    <div>{feedback.exampleEn}</div>
                    {feedback.exampleZh && <div className="text-xs text-slate-500 mt-0.5">{feedback.exampleZh}</div>}
                  </div>
                )}
                <div className="flex items-center gap-2 mt-1">
                  <span className="px-3 py-1 rounded-full bg-emerald-100 border border-emerald-300 text-emerald-700 font-bold text-sm">
                    {feedback.speedLabel}
                  </span>
                  <span className="text-slate-700 font-mono text-sm">
                    {(feedback.timeMs / 1000).toFixed(2)} 秒
                  </span>
                </div>
                {feedback.isRetryQueued && (
                  <span className="text-xs text-amber-600 mt-1 flex items-center gap-1">
                    <RotateCcw className="w-3.5 h-3.5" />
                    反應略顯生疏，已安排在稍後再次複習
                  </span>
                )}
              </div>
            ) : (
              <div className="flex flex-col items-center gap-2 text-center">
                <XCircle className="w-12 h-12 text-rose-500 animate-shake" />
                <div className="text-xs font-semibold text-rose-500">拼寫錯誤 / 放棄</div>
                <div className="text-3xl font-extrabold text-slate-900 font-mono tracking-wider mt-0.5">
                  {feedback.targetWord}
                </div>
                <div className="text-sm text-slate-600">{feedback.translation}</div>
                {feedback.exampleEn && (
                  <div className="text-xs sm:text-sm text-slate-700 max-w-md px-3 py-1.5 rounded-xl bg-rose-50/70 border border-rose-200">
                    <div>{feedback.exampleEn}</div>
                    {feedback.exampleZh && <div className="text-xs text-slate-500 mt-0.5">{feedback.exampleZh}</div>}
                  </div>
                )}
                <span className="text-xs text-rose-600 bg-rose-50 px-3 py-1 rounded-full border border-rose-200 mt-1 flex items-center gap-1">
                  <RotateCcw className="w-3.5 h-3.5" />
                  已自動加入本回合複習池！
                </span>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Input Method Switcher Bar — 手寫/語音入口暫時隱藏
      <div className="flex items-center justify-center gap-2">
        ...
      </div>
      */}

      {/* Input Area */}
      <div className="w-full">
        {currentInputMode === 'keyboard' && (
          <KeyboardInput
            ref={keyboardInputRef}
            targetWord={currentWord.word}
            onSubmit={handleKeyboardSubmit}
            disabled={feedback?.show}
            isError={isInputError}
          />
        )}

        {currentInputMode === 'handwriting' && (
          <HandwritingInput
            targetWord={currentWord.word}
            onGradeSubmit={handleHandwritingGrade}
            disabled={feedback?.show}
          />
        )}

        {currentInputMode === 'voice' && (
          settings.voiceSpeechEngine !== 'browser' ? (
            <WhisperVoiceInput
              targetWord={currentWord.word}
              settings={settings}
              onSubmit={handleVoiceSubmit}
              onSwitchToKeyboard={() => setCurrentInputMode('keyboard')}
              disabled={feedback?.show}
            />
          ) : (
            <VoiceInput
              targetWord={currentWord.word}
              onSubmit={handleVoiceSubmit}
              onSwitchToKeyboard={() => setCurrentInputMode('keyboard')}
              disabled={feedback?.show}
              autoStart={true}
            />
          )
        )}
      </div>

      {/* Action Footer: Hint & Skip buttons */}
      <div className="flex items-center justify-between pt-2 px-2 text-xs">
        <button
          onClick={() => setShowHint(true)}
          disabled={showHint || feedback?.show}
          className="flex items-center gap-1.5 text-slate-500 hover:text-amber-600 disabled:opacity-30 transition-colors"
          title="顯示提示 (Ctrl+H)"
        >
          <HelpCircle className="w-4 h-4" />
          <span>{activeCloze ? '首字母提示 (Ctrl+H)' : '提示例句 (Ctrl+H)'}</span>
        </button>

        <button
          onClick={handleSkip}
          disabled={feedback?.show}
          className="flex items-center gap-1.5 text-slate-500 hover:text-rose-300 transition-colors"
          title="放棄這題，加入複習池 (Esc)"
        >
          <SkipForward className="w-4 h-4" />
          <span>跳過/放棄 (Esc)</span>
        </button>
      </div>
    </div>
  );
};
