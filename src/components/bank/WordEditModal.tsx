import React, { useState, useEffect } from 'react';
import { PlusCircle, Edit3, Volume2, Sparkles, Loader2 } from 'lucide-react';
import { Modal } from '../common/Modal';
import { AppSettings, WordItem } from '../../types/vocabulary';
import { useSpeech } from '../../hooks/useSpeech';
import { generateOrSearchSingleExample, hasAIConfigured } from '../../services/exampleSentenceService';

interface WordEditModalProps {
  isOpen: boolean;
  onClose: () => void;
  wordToEdit?: WordItem | null;
  settings?: AppSettings;
  onSaveWord: (wordData: {
    word: string;
    translation: string;
    pos?: string;
    phonetic?: string;
    exampleEn?: string;
    exampleZh?: string;
    tags: string[];
  }) => void;
}

export const WordEditModal: React.FC<WordEditModalProps> = ({
  isOpen,
  onClose,
  wordToEdit,
  settings,
  onSaveWord,
}) => {
  const [word, setWord] = useState('');
  const [translation, setTranslation] = useState('');
  const [pos, setPos] = useState('');
  const [phonetic, setPhonetic] = useState('');
  const [exampleEn, setExampleEn] = useState('');
  const [exampleZh, setExampleZh] = useState('');
  const [tagsInput, setTagsInput] = useState('');
  const [isGeneratingExample, setIsGeneratingExample] = useState(false);
  const [exampleNotice, setExampleNotice] = useState<string | null>(null);

  const { speak } = useSpeech(settings);

  const handleGenerateExample = async () => {
    if (!word.trim()) return;
    setIsGeneratingExample(true);
    setExampleNotice(null);
    try {
      const res = await generateOrSearchSingleExample(word.trim(), translation.trim(), pos.trim() || undefined, settings);
      if (res) {
        setExampleEn(res.exampleEn);
        if (res.exampleZh) setExampleZh(res.exampleZh);
        const srcLabel =
          res.source === 'ai_gemini' ? 'Gemini AI 生成'
          : res.source === 'ai_openai' ? 'OpenAI 生成'
          : res.source === 'tatoeba' ? 'Tatoeba 語料庫搜尋'
          : 'Free Dictionary 搜尋';
        setExampleNotice(`已透過 ${srcLabel} 填入例句`);
      } else {
        setExampleNotice('查無合適短例句，可手動輸入或在設定中填入 AI Key');
      }
    } catch {
      setExampleNotice('搜尋／生成例句失敗，請稍後重試');
    } finally {
      setIsGeneratingExample(false);
    }
  };

  useEffect(() => {
    if (wordToEdit) {
      setWord(wordToEdit.word);
      setTranslation(wordToEdit.translation);
      setPos(wordToEdit.pos || '');
      setPhonetic(wordToEdit.phonetic || '');
      setExampleEn(wordToEdit.exampleEn || '');
      setExampleZh(wordToEdit.exampleZh || '');
      setTagsInput((wordToEdit.tags || []).join(', '));
    } else {
      setWord('');
      setTranslation('');
      setPos('');
      setPhonetic('');
      setExampleEn('');
      setExampleZh('');
      setTagsInput('日常');
    }
  }, [wordToEdit, isOpen]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!word.trim() || !translation.trim()) return;

    const tags = tagsInput
      .split(/[,/，、]/)
      .map(t => t.trim())
      .filter(Boolean);

    onSaveWord({
      word: word.trim().toLowerCase(),
      translation: translation.trim(),
      pos: pos.trim() || undefined,
      phonetic: phonetic.trim() || undefined,
      exampleEn: exampleEn.trim() || undefined,
      exampleZh: exampleZh.trim() || undefined,
      tags: tags.length > 0 ? tags : ['自訂'],
    });

    onClose();
  };

  return (
    <Modal
      isOpen={isOpen}
      onClose={onClose}
      title={
        <div className="flex items-center gap-2">
          {wordToEdit ? <Edit3 className="w-5 h-5 text-indigo-400" /> : <PlusCircle className="w-5 h-5 text-indigo-400" />}
          <span>{wordToEdit ? '編輯單字資料' : '新增單字'}</span>
        </div>
      }
      maxWidth="md"
    >
      <form onSubmit={handleSubmit} className="flex flex-col gap-4">
        {/* English Word & Audio preview */}
        <div>
          <label className="text-xs font-bold text-slate-400 block mb-1">
            英文單字 (Word) *
          </label>
          <div className="flex items-center gap-2">
            <input
              type="text"
              required
              value={word}
              onChange={(e) => setWord(e.target.value)}
              placeholder="例如：vocabulary"
              className="flex-1 px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-slate-100 font-mono text-base focus:outline-none focus:border-indigo-500"
            />
            {word && (
              <button
                type="button"
                onClick={() => speak(word)}
                className="p-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-indigo-400 transition-colors"
                title="試聽發音"
              >
                <Volume2 className="w-5 h-5" />
              </button>
            )}
          </div>
        </div>

        {/* Translation */}
        <div>
          <label className="text-xs font-bold text-slate-400 block mb-1">
            中文釋義 (Translation) *
          </label>
          <input
            type="text"
            required
            value={translation}
            onChange={(e) => setTranslation(e.target.value)}
            placeholder="例如：字彙；單字庫"
            className="w-full px-3.5 py-2.5 rounded-xl bg-slate-950 border border-slate-700 text-slate-100 text-sm focus:outline-none focus:border-indigo-500"
          />
        </div>

        {/* POS & Phonetic in row */}
        <div className="grid grid-cols-2 gap-3">
          <div>
            <label className="text-xs font-bold text-slate-400 block mb-1">
              詞性 (POS)
            </label>
            <input
              type="text"
              value={pos}
              onChange={(e) => setPos(e.target.value)}
              placeholder="例如：n. / v. / adj."
              className="w-full px-3.5 py-2 rounded-xl bg-slate-950 border border-slate-700 text-slate-200 text-sm font-mono focus:outline-none focus:border-indigo-500"
            />
          </div>

          <div>
            <label className="text-xs font-bold text-slate-400 block mb-1">
              音標 (Phonetic)
            </label>
            <input
              type="text"
              value={phonetic}
              onChange={(e) => setPhonetic(e.target.value)}
              placeholder="例如：[vəˈkæbjəleri]"
              className="w-full px-3.5 py-2 rounded-xl bg-slate-950 border border-slate-700 text-slate-200 text-sm font-mono focus:outline-none focus:border-indigo-500"
            />
          </div>
        </div>

        {/* Example Sentence EN */}
        <div>
          <div className="flex items-center justify-between mb-1">
            <label className="text-xs font-bold text-slate-400">
              英文例句 (Example Sentence)
            </label>
            <button
              type="button"
              onClick={handleGenerateExample}
              disabled={!word.trim() || isGeneratingExample}
              className="inline-flex items-center gap-1 px-2.5 py-1 rounded-lg bg-indigo-500/15 hover:bg-indigo-500/25 text-indigo-500 disabled:opacity-40 text-[11px] font-semibold transition-colors"
              title={hasAIConfigured(settings) ? '使用 AI 或免費例句庫產生短例句' : '從免費例句庫搜尋短例句'}
            >
              {isGeneratingExample ? (
                <Loader2 className="w-3 h-3 animate-spin" />
              ) : (
                <Sparkles className="w-3 h-3" />
              )}
              <span>{isGeneratingExample ? '處理中...' : hasAIConfigured(settings) ? 'AI / 搜尋例句' : '自動搜尋例句'}</span>
            </button>
          </div>
          <div className="flex items-center gap-2">
            <input
              type="text"
              value={exampleEn}
              onChange={(e) => setExampleEn(e.target.value)}
              placeholder="例如：Build your vocabulary step by step."
              className="flex-1 px-3.5 py-2 rounded-xl bg-slate-950 border border-slate-700 text-slate-200 text-sm focus:outline-none focus:border-indigo-500"
            />
            {exampleEn.trim() && (
              <button
                type="button"
                onClick={() => speak(exampleEn.trim())}
                className="p-2.5 rounded-xl bg-slate-800 hover:bg-slate-700 text-indigo-400 transition-colors shrink-0"
                title="試聽整句發音"
              >
                <Volume2 className="w-4 h-4" />
              </button>
            )}
          </div>
          {exampleNotice && (
            <p className="text-[11px] text-emerald-500 mt-1">{exampleNotice}</p>
          )}
        </div>

        {/* Example Sentence ZH */}
        <div>
          <label className="text-xs font-bold text-slate-400 block mb-1">
            例句中文翻譯 (Sentence Translation)
          </label>
          <input
            type="text"
            value={exampleZh}
            onChange={(e) => setExampleZh(e.target.value)}
            placeholder="例如：循序漸進地擴充你的單字量。"
            className="w-full px-3.5 py-2 rounded-xl bg-slate-950 border border-slate-700 text-slate-200 text-sm focus:outline-none focus:border-indigo-500"
          />
        </div>

        {/* Tags */}
        <div>
          <label className="text-xs font-bold text-slate-400 block mb-1">
            標籤分類 (以逗號分隔)
          </label>
          <input
            type="text"
            value={tagsInput}
            onChange={(e) => setTagsInput(e.target.value)}
            placeholder="例如：基礎, 多益, 生活"
            className="w-full px-3.5 py-2 rounded-xl bg-slate-950 border border-slate-700 text-slate-200 text-sm focus:outline-none focus:border-indigo-500"
          />
        </div>

        {/* Submit */}
        <div className="flex items-center justify-end gap-3 pt-2">
          <button
            type="button"
            onClick={onClose}
            className="py-2.5 px-4 rounded-xl bg-slate-800 hover:bg-slate-700 text-slate-300 text-xs font-semibold"
          >
            取消
          </button>
          <button
            type="submit"
            disabled={!word.trim() || !translation.trim()}
            className="py-2.5 px-6 rounded-xl bg-indigo-600 hover:bg-indigo-500 disabled:opacity-40 text-white text-xs font-bold shadow-md shadow-indigo-950/40"
          >
            {wordToEdit ? '儲存修改' : '加入單字庫'}
          </button>
        </div>
      </form>
    </Modal>
  );
};
