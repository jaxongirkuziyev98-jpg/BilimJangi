import { GoogleGenAI, ThinkingLevel, Type } from '@google/genai';
import { Request, Response } from 'express';
import { Language } from '../shared/types';

const TEXT_MODEL_CHAIN = [
  ...(process.env.GEMINI_MODEL?.trim() ? [process.env.GEMINI_MODEL.trim()] : []),
  'gemini-4-hydrogen',
  'gemini-3.1-flash-lite',
  'gemini-2.5-flash',
] as const;

const TTS_MODEL_CHAIN = [
  'gemini-3.8-flash-lite-tts',
  'gemini-2.5-flash-preview-tts',
] as const;

function resolveGeminiApiKey(): string | null {
  const candidates = [
    process.env.GEMINI_API_KEY,
    process.env.GOOGLE_API_KEY,
    process.env.API_KEY,
  ];
  for (const raw of candidates) {
    const trimmed = raw?.trim().replace(/^["']|["']$/g, '').trim();
    if (trimmed && trimmed !== 'MY_GEMINI_API_KEY') {
      return trimmed;
    }
  }
  return null;
}

function getAiClient(): GoogleGenAI | null {
  const apiKey = resolveGeminiApiKey();
  if (!apiKey) {
    return null;
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      apiVersion: 'v1beta',
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

function getUnavailableServiceMessage(lang: Language): string {
  if (lang === 'ru') {
    return 'Сервис AI-наставника временно недоступен на сервере. Пожалуйста, попробуйте чуть позже.';
  }
  if (lang === 'en') {
    return 'AI tutor service is temporarily unavailable on the server. Please try again shortly.';
  }
  return "AI ustoz xizmati hozircha serverda vaqtincha mavjud emas. Iltimos, birozdan so'ng qayta urinib ko'ring.";
}

function getLangInstruction(lang: Language): string {
  if (lang === 'ru') return 'Russian (Русский)';
  if (lang === 'en') return 'English';
  return "Uzbek (O'zbek tili, Latin script)";
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function safeStr(val: unknown, fallback = ''): string {
  if (typeof val === 'string') return val;
  if (typeof val === 'number' || typeof val === 'boolean') return String(val);
  return fallback;
}

function safeParseJsonObject(raw: string | undefined): Record<string, unknown> {
  const text = (raw || '').trim();
  if (!text) return {};
  const stripped = text
    .replace(/^```(?:json)?\s*/i, '')
    .replace(/\s*```$/i, '')
    .trim();
  try {
    const parsed = JSON.parse(stripped);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

function extractRawErrorDetails(err: unknown): { code?: number; message: string } {
  const raw = err instanceof Error ? err.message : String(err ?? 'Unknown AI error');
  try {
    const parsed = JSON.parse(raw) as {
      error?: { code?: number; message?: string; status?: string };
    };
    if (parsed?.error) {
      return {
        code: typeof parsed.error.code === 'number' ? parsed.error.code : undefined,
        message: parsed.error.message || raw,
      };
    }
  } catch {
    // Not raw JSON
  }
  const statusObj = err as { status?: number; code?: number };
  return {
    code:
      typeof statusObj?.status === 'number'
        ? statusObj.status
        : typeof statusObj?.code === 'number'
          ? statusObj.code
          : undefined,
    message: raw,
  };
}

function isTransientOverload(err: unknown): boolean {
  const { code, message } = extractRawErrorDetails(err);
  if (code === 503 || code === 429 || code === 500) return true;
  const lower = message.toLowerCase();
  return (
    lower.includes('503') ||
    lower.includes('unavailable') ||
    lower.includes('high demand') ||
    lower.includes('overloaded') ||
    lower.includes('resource_exhausted') ||
    lower.includes('429')
  );
}

function isModelNotFoundError(err: unknown): boolean {
  const { code, message } = extractRawErrorDetails(err);
  if (code === 404) return true;
  const lower = message.toLowerCase();
  return (
    lower.includes('404') ||
    lower.includes('not_found') ||
    lower.includes('not found') ||
    lower.includes('is not supported for generatecontent')
  );
}

function formatCleanAiError(err: unknown, lang: Language): { statusCode: number; message: string } {
  const { code, message } = extractRawErrorDetails(err);
  const lower = message.toLowerCase();
  if (
    code === 400 ||
    code === 403 ||
    lower.includes('api_key_invalid') ||
    lower.includes('api key not valid') ||
    lower.includes('permission_denied')
  ) {
    console.warn('Gemini API key rejected on server:', code, message);
    const statusCode = code === 403 ? 403 : 400;
    return {
      statusCode,
      message: getUnavailableServiceMessage(lang),
    };
  }
  if (isTransientOverload(err)) {
    const statusCode = code === 429 ? 429 : 503;
    if (lang === 'ru') {
      return {
        statusCode,
        message: 'AI-сервер сейчас перегружен. Пожалуйста, нажмите «Повторить» через пару секунд.',
      };
    }
    if (lang === 'en') {
      return {
        statusCode,
        message: 'AI tutor is temporarily busy due to high demand. Please retry in a few seconds.',
      };
    }
    return {
      statusCode,
      message: "AI ustoz serveri hozirda band. Iltimos, bir necha soniyadan so'ng «Qayta urinish» ni bosing.",
    };
  }
  return {
    statusCode: code && code >= 400 && code < 600 ? code : 500,
    message,
  };
}

async function generateWithFallback(
  ai: GoogleGenAI,
  buildRequest: (model: string) => Parameters<GoogleGenAI['models']['generateContent']>[0]
) {
  let lastError: unknown;
  for (let mIdx = 0; mIdx < TEXT_MODEL_CHAIN.length; mIdx++) {
    const model = TEXT_MODEL_CHAIN[mIdx];
    try {
      const reqParams = buildRequest(model);
      if (
        (model.startsWith('gemini-4') || model.startsWith('gemini-3')) &&
        reqParams.config &&
        !reqParams.config.thinkingConfig
      ) {
        reqParams.config = {
          ...reqParams.config,
          thinkingConfig: { thinkingLevel: ThinkingLevel.LOW },
        };
      }
      return await ai.models.generateContent(reqParams);
    } catch (err) {
      lastError = err;
      if (isModelNotFoundError(err)) {
        continue;
      }
      if (!isTransientOverload(err)) {
        throw err;
      }
      if (mIdx < TEXT_MODEL_CHAIN.length - 1) {
        await sleep(350);
      }
    }
  }
  throw lastError;
}

interface IncomingAttempt {
  question: string;
  yourAnswer: string;
  correctAnswer: string;
  correct: boolean;
}

export async function handleExplainMistakes(req: Request, res: Response): Promise<void> {
  const ai = getAiClient();
  const body = (req.body ?? {}) as {
    playerName?: string;
    subjectName?: string;
    language?: Language;
    correctCount?: number;
    wrongCount?: number;
    attempts?: IncomingAttempt[];
  };
  const lang: Language = body.language === 'ru' || body.language === 'en' ? body.language : 'uz';

  if (!ai) {
    console.warn('AI explain-mistakes skipped: server Gemini key is not configured.');
    res.status(503).json({
      error: getUnavailableServiceMessage(lang),
    });
    return;
  }

  try {
    const langName = getLangInstruction(lang);
    const playerName = String(body.playerName || 'Student').slice(0, 40);
    const subjectName = String(body.subjectName || 'General').slice(0, 40);
    const correctCount = Number(body.correctCount) || 0;
    const wrongCount = Number(body.wrongCount) || 0;
    const attempts = Array.isArray(body.attempts) ? body.attempts : [];
    const wrongAttempts = attempts.filter((a) => !a.correct).slice(0, 6);

    const prompt =
      wrongAttempts.length > 0
        ? `You are an encouraging, crystal-clear personal AI tutor for "${playerName}" in "${subjectName}".
Reply ONLY in ${langName}.
Match summary: ${correctCount} correct, ${wrongCount} wrong.
Below are the questions the student answered WRONG:
${wrongAttempts
  .map(
    (m, i) =>
      `${i + 1}. Question: ${m.question}\n   Student chose: ${m.yourAnswer}\n   Correct answer: ${m.correctAnswer}`
  )
  .join('\n')}

Tasks:
1. "greeting": Warm 1-2 sentence greeting mentioning ${playerName}, ${correctCount} correct and ${wrongCount} wrong answers.
2. "overallSummary": 2 concise sentences summarizing their performance and encouraging improvement.
3. "spokenScript": Natural spoken script (3-5 clear sentences, plain text without markdown/emojis) explaining the main mistake(s) warmly as a voice tutor speaking aloud.
4. "mistakes": For EACH wrong question above, provide:
   - question, yourAnswer, correctAnswer
   - explanation: Clear step-by-step written explanation (2-4 sentences) showing WHY their choice was wrong and HOW to solve it properly.
   - ruleTip: 1 crisp memorable formula or rule.
   - diagram: Visual drawing blueprint so our whiteboard draws it step by step:
     * Choose type="comparison_bars" if numeric values can be compared (populate wrongValue & correctValue numbers), type="equation_steps" for step-by-step calculations, or type="concept_diagram" for conceptual/factual subjects.
     * Include a concise "title", optional "formula", 3 to 4 ordered "nodes" ({ label, sublabel, status: "step" | "wrong" | "correct" | "neutral" }), and a crisp "conclusion".`
        : `You are an encouraging AI tutor for "${playerName}" in "${subjectName}".
Reply ONLY in ${langName}.
Match summary: ${correctCount} correct, 0 wrong answers!
Recent answered questions:
${attempts
  .slice(0, 3)
  .map((a, i) => `${i + 1}. ${a.question} -> ${a.correctAnswer}`)
  .join('\n')}

Tasks:
1. Celebrate their zero-mistake accuracy (${correctCount} correct, 0 wrong) in "greeting" and "overallSummary".
2. Write a short cheerful "spokenScript" (2-3 plain text sentences for TTS voice synthesis).
3. Return "mistakes" as an empty array [] (or 0 items).`;

    const response = await generateWithFallback(ai, (model) => ({
      model,
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            greeting: { type: Type.STRING },
            overallSummary: { type: Type.STRING },
            spokenScript: { type: Type.STRING },
            mistakes: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  question: { type: Type.STRING },
                  yourAnswer: { type: Type.STRING },
                  correctAnswer: { type: Type.STRING },
                  explanation: { type: Type.STRING },
                  ruleTip: { type: Type.STRING },
                  diagram: {
                    type: Type.OBJECT,
                    properties: {
                      type: { type: Type.STRING },
                      title: { type: Type.STRING },
                      formula: { type: Type.STRING },
                      wrongLabel: { type: Type.STRING },
                      wrongValue: { type: Type.NUMBER },
                      correctLabel: { type: Type.STRING },
                      correctValue: { type: Type.NUMBER },
                      conclusion: { type: Type.STRING },
                      nodes: {
                        type: Type.ARRAY,
                        items: {
                          type: Type.OBJECT,
                          properties: {
                            label: { type: Type.STRING },
                            sublabel: { type: Type.STRING },
                            status: { type: Type.STRING },
                          },
                          required: ['label', 'status'],
                        },
                      },
                    },
                    required: ['type', 'title', 'nodes', 'conclusion'],
                  },
                },
                required: [
                  'question',
                  'yourAnswer',
                  'correctAnswer',
                  'explanation',
                  'ruleTip',
                  'diagram',
                ],
              },
            },
          },
          required: ['greeting', 'overallSummary', 'spokenScript', 'mistakes'],
        },
      },
    }));

    const parsed = JSON.parse(response.text || '{}');
    res.json({
      correctCount,
      wrongCount,
      greeting: parsed.greeting || '',
      overallSummary: parsed.overallSummary || '',
      spokenScript: parsed.spokenScript || '',
      mistakes: Array.isArray(parsed.mistakes) ? parsed.mistakes : [],
    });
  } catch (err) {
    console.error('AI explain-mistakes failed:', err);
    const cleaned = formatCleanAiError(err, lang);
    res.status(cleaned.statusCode).json({ error: cleaned.message });
  }
}

export async function handleAiSpeak(req: Request, res: Response): Promise<void> {
  const ai = getAiClient();
  const body = (req.body ?? {}) as { text?: string; language?: Language };
  const lang = body.language === 'ru' || body.language === 'en' ? body.language : 'uz';

  if (!ai) {
    console.warn('AI speak skipped: server Gemini key is not configured.');
    res.status(503).json({
      error: getUnavailableServiceMessage(lang),
    });
    return;
  }

  try {
    const text = String(body.text ?? '').trim().slice(0, 1200);
    if (!text) {
      res.status(400).json({ error: 'Text is required for speech generation.' });
      return;
    }

    const ttsPrompt =
      lang === 'ru'
        ? `Прочитай тёплым и понятным голосом учителя: ${text}`
        : lang === 'en'
          ? `Read aloud in a warm, clear tutor voice: ${text}`
          : `Samimiy va tushunarli ustoz ovozi bilan o'qib ber: ${text}`;

    const runTts = async (model: string, withVoiceConfig: boolean) => {
      return ai.models.generateContent({
        model,
        contents: [
          {
            role: 'user',
            parts: [{ text: ttsPrompt }],
          },
        ],
        config: withVoiceConfig
          ? {
              responseModalities: ['AUDIO'],
              speechConfig: {
                voiceConfig: {
                  prebuiltVoiceConfig: { voiceName: 'Kore' },
                },
              },
            }
          : {
              responseModalities: ['AUDIO'],
            },
      });
    };

    let response;
    let lastTtsErr: unknown;
    for (const ttsModel of TTS_MODEL_CHAIN) {
      try {
        response = await runTts(ttsModel, true);
        break;
      } catch (firstErr) {
        lastTtsErr = firstErr;
        const msg = firstErr instanceof Error ? firstErr.message : '';
        if (msg.includes('speechConfig') || msg.includes('generation_config')) {
          response = await runTts(ttsModel, false);
          break;
        }
        if (isModelNotFoundError(firstErr)) {
          continue;
        }
        if (isTransientOverload(firstErr)) {
          await sleep(600);
          response = await runTts(ttsModel, true);
          break;
        }
        throw firstErr;
      }
    }
    if (!response) {
      throw lastTtsErr || new Error('TTS service unavailable');
    }

    const inlineAudio = response.candidates?.[0]?.content?.parts?.[0]?.inlineData;
    const audioBase64 = inlineAudio?.data;

    if (!audioBase64) {
      res.status(502).json({ error: 'TTS model returned empty audio data.' });
      return;
    }

    res.json({
      mimeType: inlineAudio?.mimeType || 'audio/wav',
      audioBase64,
    });
  } catch (err) {
    console.error('AI speak failed:', err);
    const cleaned = formatCleanAiError(err, lang);
    res.status(cleaned.statusCode).json({ error: cleaned.message });
  }
}

export async function handleAiChat(req: Request, res: Response): Promise<void> {
  const ai = getAiClient();
  const body = (req.body ?? {}) as {
    message?: string;
    subjectName?: string;
    language?: Language;
    contextMistakes?: Array<{ question: string; yourAnswer: string; correctAnswer: string }>;
    history?: Array<{ role: 'user' | 'assistant'; text: string }>;
  };
  const lang: Language = body.language === 'ru' || body.language === 'en' ? body.language : 'uz';

  if (!ai) {
    console.warn('AI chat skipped: server Gemini key is not configured.');
    res.status(503).json({
      error: getUnavailableServiceMessage(lang),
    });
    return;
  }

  try {
    const userMsg = String(body.message ?? '').trim().slice(0, 500);
    if (!userMsg) {
      res.status(400).json({ error: 'Message is required.' });
      return;
    }

    const langName = getLangInstruction(lang);
    const subjectName = String(body.subjectName || 'General').slice(0, 40);
    const mistakesText = (body.contextMistakes ?? [])
      .slice(0, 5)
      .map((m, i) => `${i + 1}. Q: ${m.question} | Student: ${m.yourAnswer} | Right: ${m.correctAnswer}`)
      .join('\n');
    const historyText = (body.history ?? [])
      .slice(-6)
      .map((h) => `${h.role === 'user' ? 'Student' : 'Tutor'}: ${h.text}`)
      .join('\n');

    const prompt = `You are a helpful AI tutor for ${subjectName}. Reply ONLY in ${langName}.
Match mistakes context:
${mistakesText || 'No mistakes recorded.'}

Conversation so far:
${historyText || 'None'}

Student asks: "${userMsg}"

Return JSON with:
- "reply": Clear, friendly written explanation (2-5 sentences).
- "spokenReply": Shorter conversational version suitable to read aloud (1-3 plain text sentences, no markdown).
- "diagram": Optional visual drawing blueprint (title, formula, type: "equation_steps"|"comparison_bars"|"concept_diagram", 3 nodes, conclusion) ONLY if a visual sketch helps answer the follow-up.`;

    const response = await generateWithFallback(ai, (model) => ({
      model,
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            reply: { type: Type.STRING },
            spokenReply: { type: Type.STRING },
            diagram: {
              type: Type.OBJECT,
              properties: {
                type: { type: Type.STRING },
                title: { type: Type.STRING },
                formula: { type: Type.STRING },
                conclusion: { type: Type.STRING },
                nodes: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      label: { type: Type.STRING },
                      sublabel: { type: Type.STRING },
                      status: { type: Type.STRING },
                    },
                    required: ['label', 'status'],
                  },
                },
              },
              required: ['type', 'title', 'nodes', 'conclusion'],
            },
          },
          required: ['reply', 'spokenReply'],
        },
      },
    }));

    const parsed = JSON.parse(response.text || '{}');
    res.json({
      reply: parsed.reply || '',
      spokenReply: parsed.spokenReply || parsed.reply || '',
      diagram: parsed.diagram || undefined,
    });
  } catch (err) {
    console.error('AI chat failed:', err);
    const cleaned = formatCleanAiError(err, lang);
    res.status(cleaned.statusCode).json({ error: cleaned.message });
  }
}

export async function handleExplainQuestion(req: Request, res: Response): Promise<void> {
  const ai = getAiClient();
  const body = (req.body ?? {}) as {
    playerName?: string;
    subjectName?: string;
    language?: Language;
    question?: string;
    yourAnswer?: string;
    correctAnswer?: string;
  };
  const lang: Language = body.language === 'ru' || body.language === 'en' ? body.language : 'uz';

  if (!ai) {
    console.warn('AI explain-question skipped: server Gemini key is not configured.');
    res.status(503).json({
      error: getUnavailableServiceMessage(lang),
    });
    return;
  }

  try {
    const langName = getLangInstruction(lang);
    const playerName = String(body.playerName || 'Student').slice(0, 40);
    const subjectName = String(body.subjectName || 'General').slice(0, 40);
    const question = String(body.question || '').trim().slice(0, 350);
    const yourAnswer = String(body.yourAnswer || '—').trim().slice(0, 120);
    const correctAnswer = String(body.correctAnswer || '').trim().slice(0, 120);

    if (!question) {
      res.status(400).json({ error: 'Question is required.' });
      return;
    }

    const prompt = `You are a warm, visual interactive tutor for "${playerName}" in "${subjectName}".
Reply ONLY in ${langName}.
The student answered this question WRONG:
- Question: "${question}"
- Student chose: "${yourAnswer}"
- Correct answer: "${correctAnswer}"

Design a step-by-step dark chalkboard visual lesson (3 to 4 progressive steps) on a 640x340 coordinate board (keep all "strokes" inside the LEFT drawing area x in [100..340] and y in [80..290]; reserve y < 65 for "boardHeading", and reserve the RIGHT side x >= 365 for "boardNote").
Draw clear illustrative vector strokes on the LEFT (x: 100..340) and put each step's concise note/formula in "boardNote" (<= 26 chars).
For math, draw visual blocks/number steps/bars/lines; for biology/chemistry/physics/geography/etc., draw simple recognizable chalk sketches (e.g., plant/sun, beaker/bubbles, circuit/arrows, triangle/angles, globe/equator) using:
- kind="line": x1,y1 to x2,y2
- kind="arrow": x1,y1 to x2,y2
- kind="circle": center x1,y1, radius r
- kind="rect": top-left x1,y1, width x2, height y2
- kind="curve": quadratic bezier from x1,y1 via control cx,cy to x2,y2
- kind="label": short chalk label in "text" at x1,y1 (inside x: 100..310)
Always set vibrant chalk hex "color" on every stroke: "#38BDF8" (cyan), "#22C55E" (green), "#FACC15" (yellow), "#F97316" (orange), "#A78BFA" (violet), "#F43F5E" (coral).

Return JSON with:
- "boardHeading": Short 2-4 word chalkboard title (e.g. "9 × 8 ni hisoblash" or "Fotosintez jarayoni")
- "explanation": Clear 2-4 sentence written explanation of why "${yourAnswer}" was wrong and how to get "${correctAnswer}".
- "ruleTip": 1 crisp memorable formula or rule.
- "spokenScript": Natural connected 3-4 sentence voice script combining all steps smoothly without emojis or markdown.
- "steps": Array of 3 to 4 steps, each with:
  * "boardNote": Very short note written on board (optional, <= 28 chars)
  * "spokenLine": 1-2 clear subtitle sentences spoken during this step (<= 160 chars)
  * "strokes": 2 to 5 ChalkboardStroke objects drawn during this step.`;

    const response = await generateWithFallback(ai, (model) => ({
      model,
      contents: prompt,
      config: {
        responseMimeType: 'application/json',
        responseSchema: {
          type: Type.OBJECT,
          properties: {
            boardHeading: { type: Type.STRING },
            explanation: { type: Type.STRING },
            ruleTip: { type: Type.STRING },
            spokenScript: { type: Type.STRING },
            steps: {
              type: Type.ARRAY,
              items: {
                type: Type.OBJECT,
                properties: {
                  boardNote: { type: Type.STRING },
                  spokenLine: { type: Type.STRING },
                  strokes: {
                    type: Type.ARRAY,
                    items: {
                      type: Type.OBJECT,
                      properties: {
                        kind: { type: Type.STRING },
                        color: { type: Type.STRING },
                        x1: { type: Type.NUMBER },
                        y1: { type: Type.NUMBER },
                        x2: { type: Type.NUMBER },
                        y2: { type: Type.NUMBER },
                        r: { type: Type.NUMBER },
                        cx: { type: Type.NUMBER },
                        cy: { type: Type.NUMBER },
                        text: { type: Type.STRING },
                      },
                      required: ['kind', 'x1', 'y1'],
                    },
                  },
                },
                required: ['spokenLine', 'strokes'],
              },
            },
          },
          required: ['boardHeading', 'explanation', 'ruleTip', 'spokenScript', 'steps'],
        },
      },
    }));

    const parsed = safeParseJsonObject(response.text);
    const validKinds = new Set(['line', 'circle', 'rect', 'arrow', 'curve', 'label']);
    const rawSteps = Array.isArray(parsed.steps) ? parsed.steps : [];
    const normalizedSteps = rawSteps
      .map((stepRaw) => {
        if (!stepRaw || typeof stepRaw !== 'object') return null;
        const stepObj = stepRaw as Record<string, unknown>;
        const rawStrokes = Array.isArray(stepObj.strokes) ? stepObj.strokes : [];
        const strokes = rawStrokes
          .map((stRaw) => {
            if (!stRaw || typeof stRaw !== 'object') return null;
            const st = stRaw as Record<string, unknown>;
            const kind = safeStr(st.kind, 'line').toLowerCase();
            const x1 = Number(st.x1);
            const y1 = Number(st.y1);
            return {
              kind: validKinds.has(kind) ? kind : 'line',
              color: safeStr(st.color) || '#38BDF8',
              x1: Number.isFinite(x1) ? x1 : 140,
              y1: Number.isFinite(y1) ? y1 : 150,
              ...(Number.isFinite(Number(st.x2)) ? { x2: Number(st.x2) } : {}),
              ...(Number.isFinite(Number(st.y2)) ? { y2: Number(st.y2) } : {}),
              ...(Number.isFinite(Number(st.r)) ? { r: Number(st.r) } : {}),
              ...(Number.isFinite(Number(st.cx)) ? { cx: Number(st.cx) } : {}),
              ...(Number.isFinite(Number(st.cy)) ? { cy: Number(st.cy) } : {}),
              ...(st.text !== undefined ? { text: safeStr(st.text) } : {}),
            };
          })
          .filter(Boolean);

        return {
          boardNote: safeStr(stepObj.boardNote).trim() || undefined,
          spokenLine: safeStr(stepObj.spokenLine) || safeStr(parsed.explanation),
          strokes,
        };
      })
      .filter(Boolean);

    res.json({
      question,
      yourAnswer,
      correctAnswer,
      boardHeading: safeStr(parsed.boardHeading, subjectName) || subjectName,
      explanation: safeStr(parsed.explanation),
      ruleTip: safeStr(parsed.ruleTip),
      spokenScript: safeStr(parsed.spokenScript) || safeStr(parsed.explanation),
      steps: normalizedSteps,
    });
  } catch (err) {
    console.error('AI explain-question failed:', err);
    const cleaned = formatCleanAiError(err, lang);
    res.status(cleaned.statusCode).json({ error: cleaned.message });
  }
}

