import { AppSettings, WordItem } from '../types/vocabulary';
import { translateToZH } from './parserService';

export interface ClozeMaskResult {
  before: string;
  after: string;
  matchedText: string;
  suffixHint: string;      // e.g. "s" when target="banana" and sentence has "bananas"
  isExactBaseForm: boolean;
  maskedSentence: string;  // plain string representation, e.g. "Monkeys like ______s."
}

export interface ExampleSentenceData {
  exampleEn: string;
  exampleZh: string;
  source: 'existing' | 'ai_gemini' | 'ai_openai' | 'tatoeba' | 'dictionary';
}

function escapeRegex(str: string): string {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Masks the target word inside an English example sentence for cloze testing.
 * Handles exact base forms, multi-word phrases, regular suffixes (preserving suffix hints),
 * and stem-modified inflections (e.g. study -> studied, make -> making, run -> running).
 */
export function maskWordInSentence(sentence: string, targetWord: string): ClozeMaskResult | null {
  if (!sentence || !targetWord) return null;
  const cleanTarget = targetWord.trim();
  if (!cleanTarget) return null;

  const escaped = escapeRegex(cleanTarget);

  // 1. Exact base form / phrase match (word boundary)
  const exactRegex = new RegExp(`\\b(${escaped})\\b`, 'i');
  const exactMatch = exactRegex.exec(sentence);
  if (exactMatch && exactMatch.index !== undefined) {
    const matchedText = exactMatch[1];
    const before = sentence.slice(0, exactMatch.index);
    const after = sentence.slice(exactMatch.index + matchedText.length);
    return {
      before,
      after,
      matchedText,
      suffixHint: '',
      isExactBaseForm: true,
      maskedSentence: `${before}______${after}`,
    };
  }

  // Only run inflection heuristics for single alphabetic words
  if (!/^[a-zA-Z]{2,}$/.test(cleanTarget)) {
    return null;
  }

  // 2. Pure suffix inflection (e.g. banana -> bananas, play -> played/playing)
  const suffixRegex = new RegExp(`\\b(${escaped})(s|es|ed|d|ing|er|est|'s)\\b`, 'i');
  const suffixMatch = suffixRegex.exec(sentence);
  if (suffixMatch && suffixMatch.index !== undefined) {
    const fullMatch = suffixMatch[0];
    const suffixHint = suffixMatch[2];
    const before = sentence.slice(0, suffixMatch.index);
    const after = sentence.slice(suffixMatch.index + fullMatch.length);
    return {
      before,
      after,
      matchedText: fullMatch,
      suffixHint,
      isExactBaseForm: false,
      maskedSentence: `${before}______${suffixHint}${after}`,
    };
  }

  // 3. Stem-modified inflections
  const lower = cleanTarget.toLowerCase();
  const stemCandidates: string[] = [];

  // Consonant + y -> ies / ied / ier / iest (study -> studied)
  if (lower.endsWith('y') && lower.length > 2) {
    const stem = escapeRegex(lower.slice(0, -1));
    stemCandidates.push(`${stem}(?:ies|ied|ier|iest)`);
  }
  // Trailing silent e -> ing / ed / er / est (make -> making)
  if (lower.endsWith('e') && lower.length > 2) {
    const stem = escapeRegex(lower.slice(0, -1));
    stemCandidates.push(`${stem}(?:ing|ed|er|est)`);
  }
  // Doubled final consonant -> ed / ing / er / est (run -> running, stop -> stopped)
  if (lower.length >= 3 && /[bcdfghjklmnpqrstvwxyz]$/.test(lower)) {
    const doubled = escapeRegex(lower + lower.slice(-1));
    stemCandidates.push(`${doubled}(?:ed|ing|er|est)`);
  }

  if (stemCandidates.length > 0) {
    const stemRegex = new RegExp(`\\b(${stemCandidates.join('|')})\\b`, 'i');
    const stemMatch = stemRegex.exec(sentence);
    if (stemMatch && stemMatch.index !== undefined) {
      const fullMatch = stemMatch[1];
      const before = sentence.slice(0, stemMatch.index);
      const after = sentence.slice(stemMatch.index + fullMatch.length);
      return {
        before,
        after,
        matchedText: fullMatch,
        suffixHint: '',
        isExactBaseForm: false,
        maskedSentence: `${before}______${after}`,
      };
    }
  }

  return null;
}

export function hasUsableExample(word: Pick<WordItem, 'word' | 'exampleEn'>): boolean {
  if (!word.exampleEn || !word.exampleEn.trim()) return false;
  return maskWordInSentence(word.exampleEn, word.word) !== null;
}

export function hasAIConfigured(settings?: Partial<AppSettings>): boolean {
  return Boolean(settings?.geminiApiKey?.trim() || settings?.openaiApiKey?.trim());
}

// ── Free Search: Tatoeba API + Free Dictionary API ───────────────────────────

async function fetchJsonWithTimeout(url: string, timeoutMs = 6500, signal?: AbortSignal): Promise<any | null> {
  const controller = new AbortController();
  const onAbort = () => controller.abort();
  signal?.addEventListener('abort', onAbort, { once: true });
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  try {
    const res = await fetch(url, { signal: controller.signal });
    if (!res.ok) return null;
    return await res.json();
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
    signal?.removeEventListener('abort', onAbort);
  }
}

function scoreSentenceCandidate(sentence: string, targetWord: string, hasHantZh: boolean, hasAnyZh: boolean): number {
  const mask = maskWordInSentence(sentence, targetWord);
  if (!mask) return -1;

  const trimmed = sentence.trim();
  const wordCount = trimmed.split(/\s+/).length;
  if (wordCount < 3 || wordCount > 18 || trimmed.length > 120) return -1;

  let score = 10;
  if (mask.isExactBaseForm) score += 100;
  else if (mask.suffixHint) score += 45;

  // Prefer crisp short sentences (5-11 words)
  if (wordCount >= 5 && wordCount <= 11) score += 25;
  else if (wordCount >= 4 && wordCount <= 13) score += 12;

  if (hasHantZh) score += 35;
  else if (hasAnyZh) score += 15;

  // Penalize sentences with unusual punctuation/quotes
  if (/[""«»()\[\]:;]/.test(trimmed)) score -= 15;
  if (/\d/.test(trimmed)) score -= 8;

  return score;
}

async function searchTatoeba(word: string, signal?: AbortSignal): Promise<{ exampleEn: string; exampleZh: string } | null> {
  const clean = word.trim().toLowerCase();
  const urls = [
    // Prefer sentences that already have Mandarin translations
    `https://api.tatoeba.org/unstable/sentences?lang=eng&q=${encodeURIComponent(clean)}&sort=relevance&word_count=4-12&trans:lang=cmn&limit=10`,
    // Fallback without translation filter
    `https://api.tatoeba.org/unstable/sentences?lang=eng&q=${encodeURIComponent(clean)}&sort=relevance&word_count=4-12&limit=8`,
  ];

  for (const url of urls) {
    if (signal?.aborted) return null;
    const json = await fetchJsonWithTimeout(url, 6500, signal);
    const items: any[] = Array.isArray(json?.data) ? json.data : [];
    if (items.length === 0) continue;

    let best: { exampleEn: string; exampleZh: string; score: number } | null = null;

    for (const item of items) {
      const text: string = typeof item?.text === 'string' ? item.text.trim() : '';
      if (!text) continue;

      const translations: any[] = Array.isArray(item?.translations) ? item.translations : [];
      const hantTrans = translations.find(t => t?.lang === 'cmn' && t?.script === 'Hant' && typeof t?.text === 'string');
      const anyCmnTrans = translations.find(t => t?.lang === 'cmn' && typeof t?.text === 'string');
      const zhText = (hantTrans?.text || anyCmnTrans?.text || '').trim();

      const score = scoreSentenceCandidate(text, clean, Boolean(hantTrans), Boolean(anyCmnTrans));
      if (score > (best?.score ?? -1)) {
        best = { exampleEn: text, exampleZh: zhText, score };
      }
    }

    if (best) {
      return { exampleEn: best.exampleEn, exampleZh: best.exampleZh };
    }
  }

  return null;
}

async function searchFreeDictionary(word: string, signal?: AbortSignal): Promise<string | null> {
  const clean = word.trim().toLowerCase();
  const url = `https://api.dictionaryapi.dev/api/v2/entries/en/${encodeURIComponent(clean)}`;
  const data = await fetchJsonWithTimeout(url, 6000, signal);
  if (!Array.isArray(data)) return null;

  let best: { text: string; score: number } | null = null;

  for (const entry of data) {
    const meanings = Array.isArray(entry?.meanings) ? entry.meanings : [];
    for (const meaning of meanings) {
      const defs = Array.isArray(meaning?.definitions) ? meaning.definitions : [];
      for (const def of defs) {
        if (typeof def?.example === 'string' && def.example.trim()) {
          const text = def.example.trim();
          const score = scoreSentenceCandidate(text, clean, false, false);
          if (score > (best?.score ?? -1)) {
            best = { text, score };
          }
        }
      }
    }
  }

  return best?.text ?? null;
}

export async function searchFreeExampleSentence(
  word: string,
  signal?: AbortSignal
): Promise<ExampleSentenceData | null> {
  // 1. Try Tatoeba first (curated short sentences with zh-TW translations)
  const tatoeba = await searchTatoeba(word, signal);
  if (tatoeba) {
    let exampleZh = tatoeba.exampleZh;
    if (!exampleZh && !signal?.aborted) {
      exampleZh = await translateToZH(tatoeba.exampleEn).catch(() => '');
    }
    return {
      exampleEn: tatoeba.exampleEn,
      exampleZh,
      source: 'tatoeba',
    };
  }

  if (signal?.aborted) return null;

  // 2. Fallback to Free Dictionary API (scanning all meanings/definitions)
  const dictExample = await searchFreeDictionary(word, signal);
  if (dictExample) {
    const exampleZh = !signal?.aborted ? await translateToZH(dictExample).catch(() => '') : '';
    return {
      exampleEn: dictExample,
      exampleZh,
      source: 'dictionary',
    };
  }

  return null;
}

// ── AI Generation: Gemini API & OpenAI API ───────────────────────────────────

function buildClozePrompt(words: Array<{ word: string; translation?: string; pos?: string }>): string {
  const listText = words
    .map(w => `- ${w.word}${w.pos ? ` (${w.pos})` : ''}${w.translation ? ` : ${w.translation}` : ''}`)
    .join('\n');

  return [
    'You are an English teacher creating short, natural fill-in-the-blank (cloze) example sentences for vocabulary learners in Taiwan.',
    'For each word below, produce ONE short, clear everyday English sentence and its natural Traditional Chinese (繁體中文) translation.',
    'STRICT RULES:',
    '1. Each English sentence must be 6 to 12 words long, natural, and give enough context to guess the word.',
    '2. CRITICAL: The target word MUST appear in its EXACT base form as listed (do NOT add -s, -es, -ed, -ing, or change tense/plural).',
    '3. Match the Chinese meaning provided for each word.',
    '4. Return ONLY valid JSON with this exact schema: {"items":[{"word":"...","exampleEn":"...","exampleZh":"..."}]}',
    '',
    'Words:',
    listText,
  ].join('\n');
}

function parseAIJsonResponse(rawText: string): Array<{ word: string; exampleEn: string; exampleZh: string }> {
  if (!rawText) return [];
  const cleaned = rawText.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/i, '').trim();
  try {
    const parsed = JSON.parse(cleaned);
    const arr = Array.isArray(parsed) ? parsed : Array.isArray(parsed?.items) ? parsed.items : [];
    return arr
      .filter((x: any) => typeof x?.word === 'string' && typeof x?.exampleEn === 'string')
      .map((x: any) => ({
        word: x.word.trim().toLowerCase(),
        exampleEn: x.exampleEn.trim(),
        exampleZh: typeof x.exampleZh === 'string' ? x.exampleZh.trim() : '',
      }));
  } catch {
    return [];
  }
}

async function generateWithGemini(
  words: Array<{ word: string; translation?: string; pos?: string }>,
  apiKey: string,
  signal?: AbortSignal
): Promise<Map<string, ExampleSentenceData>> {
  const result = new Map<string, ExampleSentenceData>();
  const models = ['gemini-2.5-flash', 'gemini-2.0-flash'];
  const prompt = buildClozePrompt(words);

  for (const model of models) {
    if (signal?.aborted) break;
    try {
      const res = await fetch(
        `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(apiKey)}`,
        {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          signal,
          body: JSON.stringify({
            contents: [{ parts: [{ text: prompt }] }],
            generationConfig: {
              responseMimeType: 'application/json',
              temperature: 0.4,
            },
          }),
        }
      );

      if (!res.ok) continue;
      const data = await res.json();
      const text = data?.candidates?.[0]?.content?.parts?.[0]?.text || '';
      const parsed = parseAIJsonResponse(text);

      for (const item of parsed) {
        if (maskWordInSentence(item.exampleEn, item.word)) {
          result.set(item.word, {
            exampleEn: item.exampleEn,
            exampleZh: item.exampleZh,
            source: 'ai_gemini',
          });
        }
      }

      if (result.size > 0) break;
    } catch {
      // try next model or fallback
    }
  }

  return result;
}

async function generateWithOpenAI(
  words: Array<{ word: string; translation?: string; pos?: string }>,
  apiKey: string,
  signal?: AbortSignal
): Promise<Map<string, ExampleSentenceData>> {
  const result = new Map<string, ExampleSentenceData>();
  if (signal?.aborted) return result;

  try {
    const res = await fetch('https://api.openai.com/v1/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${apiKey}`,
      },
      signal,
      body: JSON.stringify({
        model: 'gpt-4o-mini',
        temperature: 0.4,
        response_format: { type: 'json_object' },
        messages: [
          {
            role: 'system',
            content: 'You output strict JSON only.',
          },
          {
            role: 'user',
            content: buildClozePrompt(words),
          },
        ],
      }),
    });

    if (!res.ok) return result;
    const data = await res.json();
    const text = data?.choices?.[0]?.message?.content || '';
    const parsed = parseAIJsonResponse(text);

    for (const item of parsed) {
      if (maskWordInSentence(item.exampleEn, item.word)) {
        result.set(item.word, {
          exampleEn: item.exampleEn,
          exampleZh: item.exampleZh,
          source: 'ai_openai',
        });
      }
    }
  } catch {
    // ignore and let free search fallback handle
  }

  return result;
}

// ── Combined Hybrid Pipeline ─────────────────────────────────────────────────

export interface EnsureExamplesOptions {
  forceRegenerate?: boolean;
  signal?: AbortSignal;
  onProgress?: (done: number, total: number, stage: 'ai' | 'search' | 'translate') => void;
}

/**
 * Ensures every word in the given list has a usable example sentence for cloze mode.
 * Combines:
 *   1. Existing WordItem.exampleEn / exampleZh
 *   2. AI batch generation (Gemini / OpenAI) if an API key is configured
 *   3. Free corpus & dictionary search (Tatoeba + Free Dictionary + zh-TW translation)
 *
 * Returns a Map keyed by word.id with newly enriched { exampleEn, exampleZh }.
 */
export async function ensureExampleSentences(
  words: WordItem[],
  settings?: Partial<AppSettings>,
  options: EnsureExamplesOptions = {}
): Promise<Map<string, { exampleEn: string; exampleZh: string }>> {
  const { forceRegenerate = false, signal, onProgress } = options;
  const enrichedById = new Map<string, { exampleEn: string; exampleZh: string }>();

  // Words that need a new English example sentence
  const missingEnWords = words.filter(w => forceRegenerate || !hasUsableExample(w));
  // Words that already have a usable English sentence but lack Chinese translation
  const missingZhOnlyWords = words.filter(
    w => !forceRegenerate && hasUsableExample(w) && (!w.exampleZh || !w.exampleZh.trim())
  );

  const totalWork = missingEnWords.length + missingZhOnlyWords.length;
  if (totalWork === 0) return enrichedById;

  let doneCount = 0;

  // Step 1: Translate any existing English sentences that only lack exampleZh
  for (const w of missingZhOnlyWords) {
    if (signal?.aborted) return enrichedById;
    onProgress?.(doneCount, totalWork, 'translate');
    const zh = await translateToZH(w.exampleEn!).catch(() => '');
    if (zh) {
      enrichedById.set(w.id, { exampleEn: w.exampleEn!, exampleZh: zh });
    }
    doneCount++;
    onProgress?.(doneCount, totalWork, 'translate');
  }

  // Track which words still need English sentences
  let remaining = [...missingEnWords];

  // Step 2: AI Batch Generation (if Gemini or OpenAI API key is configured)
  const geminiKey = settings?.geminiApiKey?.trim();
  const openaiKey = settings?.openaiApiKey?.trim();

  if (remaining.length > 0 && (geminiKey || openaiKey) && !signal?.aborted) {
    const CHUNK_SIZE = 12;
    const stillMissing: WordItem[] = [];

    for (let i = 0; i < remaining.length; i += CHUNK_SIZE) {
      if (signal?.aborted) break;
      const chunk = remaining.slice(i, i + CHUNK_SIZE);
      onProgress?.(doneCount, totalWork, 'ai');

      const payload = chunk.map(w => ({
        word: w.word,
        translation: w.translation,
        pos: w.pos,
      }));

      let aiResults = new Map<string, ExampleSentenceData>();
      if (geminiKey) {
        aiResults = await generateWithGemini(payload, geminiKey, signal);
      }
      if (aiResults.size < chunk.length && openaiKey && !signal?.aborted) {
        const missingForOpenAI = payload.filter(p => !aiResults.has(p.word.toLowerCase()));
        if (missingForOpenAI.length > 0) {
          const openAIResults = await generateWithOpenAI(missingForOpenAI, openaiKey, signal);
          openAIResults.forEach((v, k) => aiResults.set(k, v));
        }
      }

      for (const w of chunk) {
        const hit = aiResults.get(w.word.toLowerCase());
        if (hit) {
          enrichedById.set(w.id, { exampleEn: hit.exampleEn, exampleZh: hit.exampleZh });
          doneCount++;
          onProgress?.(doneCount, totalWork, 'ai');
        } else {
          stillMissing.push(w);
        }
      }
    }

    remaining = stillMissing;
  }

  // Step 3: Free Search Fallback (Tatoeba + Free Dictionary + zh-TW translation)
  if (remaining.length > 0 && !signal?.aborted) {
    const CONCURRENCY = 4;
    let cursor = 0;

    const worker = async () => {
      while (cursor < remaining.length && !signal?.aborted) {
        const idx = cursor++;
        const w = remaining[idx];
        onProgress?.(doneCount, totalWork, 'search');

        const found = await searchFreeExampleSentence(w.word, signal);
        if (found) {
          enrichedById.set(w.id, {
            exampleEn: found.exampleEn,
            exampleZh: found.exampleZh,
          });
        }
        doneCount++;
        onProgress?.(doneCount, totalWork, 'search');
      }
    };

    await Promise.all(Array.from({ length: Math.min(CONCURRENCY, remaining.length) }, () => worker()));
  }

  return enrichedById;
}

/**
 * Single-word helper for WordEditModal ("✨ 搜尋 / AI 生成例句").
 */
export async function generateOrSearchSingleExample(
  word: string,
  translation: string,
  pos: string | undefined,
  settings?: Partial<AppSettings>
): Promise<ExampleSentenceData | null> {
  const clean = word.trim().toLowerCase();
  if (!clean) return null;

  const geminiKey = settings?.geminiApiKey?.trim();
  const openaiKey = settings?.openaiApiKey?.trim();

  if (geminiKey) {
    const map = await generateWithGemini([{ word: clean, translation, pos }], geminiKey);
    const hit = map.get(clean);
    if (hit) return hit;
  }

  if (openaiKey) {
    const map = await generateWithOpenAI([{ word: clean, translation, pos }], openaiKey);
    const hit = map.get(clean);
    if (hit) return hit;
  }

  return await searchFreeExampleSentence(clean);
}
