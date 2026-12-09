import express, { type Request, type Response } from 'express';
import multer from 'multer';
import mammoth from 'mammoth';
import { GoogleGenAI, Type, type GenerateContentResponse } from '@google/genai';

const MODEL_NAME = 'gemini-4-hydrogen';
const MODEL_CANDIDATES = ['gemini-4-hydrogen', 'gemini-3.1-flash-lite'];

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 },
});

function getAiClient(): GoogleGenAI {
  const apiKey = process.env.GEMINI_API_KEY;
  if (!apiKey) {
    throw new Error(
      'GEMINI_API_KEY is not configured. Please add your API key in Settings > Secrets or Netlify Environment Variables.'
    );
  }
  return new GoogleGenAI({
    apiKey,
    httpOptions: {
      headers: {
        'User-Agent': 'aistudio-build',
      },
    },
  });
}

async function withGeminiRetry<T>(operation: () => Promise<T>, maxRetries = 1): Promise<T> {
  let lastErr: unknown;
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    try {
      return await operation();
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const isTransient =
        msg.includes('503') ||
        msg.includes('UNAVAILABLE') ||
        msg.includes('ECONNRESET') ||
        msg.includes('ETIMEDOUT');
      if (!isTransient || attempt === maxRetries) {
        throw err;
      }
      const delayMs = 500 * Math.pow(2, attempt);
      await new Promise((resolve) => setTimeout(resolve, delayMs));
    }
  }
  throw lastErr;
}

async function withModelFallback<T>(operation: (model: string) => Promise<T>): Promise<T> {
  let lastErr: unknown;
  for (let i = 0; i < MODEL_CANDIDATES.length; i++) {
    const model = MODEL_CANDIDATES[i];
    try {
      return await withGeminiRetry(() => operation(model), 1);
    } catch (err) {
      lastErr = err;
      const msg = err instanceof Error ? err.message : String(err);
      const canFallback =
        msg.includes('429') ||
        msg.includes('RESOURCE_EXHAUSTED') ||
        msg.includes('503') ||
        msg.includes('UNAVAILABLE');
      if (!canFallback || i === MODEL_CANDIDATES.length - 1) {
        throw err;
      }
      console.warn(`[CareerPilot] ${model} unavailable or quota reached; switching to fallback model.`);
    }
  }
  throw lastErr;
}

function extractReadableErrorMessage(rawMessage: string, fallback: string): string {
  try {
    const parsed = JSON.parse(rawMessage) as { error?: { message?: string } };
    if (parsed?.error?.message) {
      return parsed.error.message;
    }
  } catch {
    // not raw JSON
  }
  return rawMessage || fallback;
}

function handleApiError(res: Response, err: unknown, fallbackMessage: string) {
  const rawMessage = err instanceof Error ? err.message : String(err);
  let status = 500;
  let message = extractReadableErrorMessage(rawMessage, fallbackMessage);

  if (
    rawMessage.includes('API_KEY_INVALID') ||
    rawMessage.includes('GEMINI_API_KEY is not configured')
  ) {
    status = 400;
    message =
      'Invalid or missing Gemini API key. Please check GEMINI_API_KEY in environment configuration.';
  } else if (rawMessage.includes('PERMISSION_DENIED') || rawMessage.includes('403')) {
    status = 403;
    message = 'API permission denied. Please verify your Gemini API key configuration.';
  } else if (rawMessage.includes('RESOURCE_EXHAUSTED') || rawMessage.includes('429')) {
    status = 429;
    message =
      'Daily free-tier Gemini API quota exceeded. Please select a billing-enabled API key to increase your quota.';
  } else if (rawMessage.includes('NOT_FOUND') || rawMessage.includes('404')) {
    status = 404;
  } else if (rawMessage.includes('503') || rawMessage.includes('UNAVAILABLE')) {
    status = 503;
    message = 'Gemini is temporarily experiencing high demand. Please try again in a few moments.';
  }

  if (status === 429 || status === 503) {
    console.warn(`[CareerPilot API] ${status}: ${message}`);
  } else {
    console.error(`[CareerPilot API Error] ${status}:`, rawMessage);
  }
  if (!res.headersSent) {
    res.status(status).json({ error: message });
  }
}

function safeParseJson<T>(raw: string | undefined, context: string): T {
  if (!raw) {
    throw new Error(`Empty response received while generating ${context}.`);
  }
  const cleaned = raw.trim().replace(/^```json\s*/i, '').replace(/```$/i, '').trim();
  try {
    return JSON.parse(cleaned) as T;
  } catch {
    throw new Error(`Invalid structured output while generating ${context}. Please try again.`);
  }
}

export function createApiApp(): express.Express {
  const app = express();
  app.use(express.json({ limit: '10mb' }));

  const router = express.Router();

  router.get('/health', (_req: Request, res: Response) => {
    res.json({ ok: true, model: MODEL_NAME, configured: Boolean(process.env.GEMINI_API_KEY) });
  });

  /* ---------------- STREAMING AI CAREER COACH ---------------- */
  router.post('/chat', async (req: Request, res: Response) => {
    try {
      const { message, history = [], context = {} } = req.body as {
        message?: string;
        history?: { role: 'user' | 'assistant'; content: string }[];
        context?: {
          name?: string;
          currentRole?: string;
          targetRole?: string;
          skills?: string;
          atsScore?: number | null;
        };
      };

      if (!message || !message.trim()) {
        res.status(400).json({ error: 'Please enter a message.' });
        return;
      }

      const ai = getAiClient();
      const systemInstruction = `You are CareerPilot AI, a senior career strategist, technical recruiter, and executive interview coach.

Candidate Context:
- Name: ${context.name || 'Candidate'}
- Current Role: ${context.currentRole || 'Not specified'}
- Target Role: ${context.targetRole || 'Not specified'}
- Core Skills: ${context.skills || 'Not specified'}
- Latest Resume ATS Score: ${context.atsScore !== null && context.atsScore !== undefined ? `${context.atsScore}/100` : 'Not yet analyzed'}

Guidelines:
- Give sharp, practical, actionable guidance tailored specifically to the candidate's target role and background.
- Format cleanly with Markdown headings, concise bullet points, numbered steps, or compact comparison tables where helpful.
- Avoid generic fluff and filler. Prioritize concrete next steps, measurable resume bullet rewrites, realistic timelines, and specific project or certification recommendations.`;

      const recentHistory = history
        .filter((turn) => typeof turn.content === 'string' && turn.content.trim().length > 0)
        .slice(-10)
        .map((turn) => ({
          role: turn.role === 'assistant' ? 'model' : 'user',
          parts: [{ text: turn.content }],
        }));

      const contents = [
        ...recentHistory,
        { role: 'user', parts: [{ text: message.trim() }] },
      ];

      res.setHeader('Content-Type', 'text/event-stream; charset=utf-8');
      res.setHeader('Cache-Control', 'no-cache, no-transform');
      res.setHeader('Connection', 'keep-alive');

      const stream = await withModelFallback((model) =>
        ai.models.generateContentStream({
          model,
          contents,
          config: {
            systemInstruction,
          },
        })
      );

      for await (const chunk of stream) {
        const c = chunk as GenerateContentResponse;
        if (c.text) {
          res.write(`data: ${JSON.stringify({ text: c.text })}\n\n`);
        }
      }

      res.write(`data: ${JSON.stringify({ done: true })}\n\n`);
      res.end();
    } catch (err) {
      if (res.headersSent) {
        const msg = err instanceof Error ? err.message : 'Streaming failed';
        res.write(`data: ${JSON.stringify({ error: msg })}\n\n`);
        res.end();
        return;
      }
      handleApiError(res, err, 'Failed to stream career coach response.');
    }
  });

  /* ---------------- REAL RESUME ANALYZER (PDF / DOCX / TXT / PASTE) ---------------- */
  router.post('/resume/analyze', upload.single('file'), async (req: Request, res: Response) => {
    try {
      const file = req.file;
      const resumeTextInput =
        typeof req.body?.resumeText === 'string' ? req.body.resumeText.trim() : '';
      const targetRole =
        typeof req.body?.targetRole === 'string' ? req.body.targetRole.trim() : '';
      const jobDescription =
        typeof req.body?.jobDescription === 'string' ? req.body.jobDescription.trim() : '';

      if (!file && !resumeTextInput) {
        res.status(400).json({ error: 'Upload a PDF, DOCX, or TXT resume, or paste resume text.' });
        return;
      }

      const ai = getAiClient();
      const promptHeader = `You are a principal technical recruiter and Applicant Tracking System (ATS) evaluation specialist.
Analyze the provided resume rigorously and honestly against modern ATS standards${
        targetRole ? ` for the target role "${targetRole}"` : ''
      }${jobDescription ? ` and the provided Job Description` : ''}.

Scoring rules:
- atsScore (0-100): realistic overall ATS compatibility and competitiveness.
- keywordMatchPct (0-100): alignment with role keywords and core stack.
- impactScore (0-100): strength of quantified metrics, ownership, and outcomes.
- formattingScore (0-100): clarity, structure, section hierarchy, and scanability.
- bulletRewrites: select 3 weak or generic bullets (or experience lines) from the resume and provide specific, quantified, action-verb rewrites with brief rationale. Do not fabricate employers, only show concrete metric placeholders like [X%] if unknown.
- Keep all lists crisp, concrete, and non-repetitive.${
        jobDescription ? `\n\nTarget Job Description:\n${jobDescription}` : ''
      }`;

      const parts: Array<
        { text: string } | { inlineData: { mimeType: string; data: string } }
      > = [{ text: promptHeader }];

      if (file) {
        const lowerName = file.originalname.toLowerCase();
        if (lowerName.endsWith('.pdf') || file.mimetype === 'application/pdf') {
          parts.push({
            inlineData: {
              mimeType: 'application/pdf',
              data: file.buffer.toString('base64'),
            },
          });
        } else if (
          lowerName.endsWith('.docx') ||
          file.mimetype ===
            'application/vnd.openxmlformats-officedocument.wordprocessingml.document'
        ) {
          const extracted = await mammoth.extractRawText({ buffer: file.buffer });
          const docText = extracted.value.trim();
          if (!docText) {
            res.status(400).json({ error: 'Could not extract readable text from this DOCX file.' });
            return;
          }
          parts.push({ text: `Resume Content:\n${docText}` });
        } else {
          const plainText = file.buffer.toString('utf-8').trim();
          if (!plainText) {
            res.status(400).json({ error: 'The uploaded file appears to be empty.' });
            return;
          }
          parts.push({ text: `Resume Content:\n${plainText}` });
        }
      } else {
        parts.push({ text: `Resume Content:\n${resumeTextInput}` });
      }

      const response = await withModelFallback((model) =>
        ai.models.generateContent({
          model,
          contents: { parts },
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                atsScore: { type: Type.INTEGER },
                keywordMatchPct: { type: Type.INTEGER },
                impactScore: { type: Type.INTEGER },
                formattingScore: { type: Type.INTEGER },
                detectedRole: { type: Type.STRING },
                summary: { type: Type.STRING },
                strengths: { type: Type.ARRAY, items: { type: Type.STRING } },
                weaknesses: { type: Type.ARRAY, items: { type: Type.STRING } },
                missingTechnicalSkills: { type: Type.ARRAY, items: { type: Type.STRING } },
                missingSoftSkills: { type: Type.ARRAY, items: { type: Type.STRING } },
                formattingIssues: { type: Type.ARRAY, items: { type: Type.STRING } },
                bulletRewrites: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      original: { type: Type.STRING },
                      improved: { type: Type.STRING },
                      rationale: { type: Type.STRING },
                    },
                    required: ['original', 'improved', 'rationale'],
                  },
                },
                improvedSummary: { type: Type.STRING },
                recommendedRoles: { type: Type.ARRAY, items: { type: Type.STRING } },
                finalVerdict: { type: Type.STRING },
              },
              required: [
                'atsScore',
                'keywordMatchPct',
                'impactScore',
                'formattingScore',
                'detectedRole',
                'summary',
                'strengths',
                'weaknesses',
                'missingTechnicalSkills',
                'missingSoftSkills',
                'formattingIssues',
                'bulletRewrites',
                'improvedSummary',
                'recommendedRoles',
                'finalVerdict',
              ],
            },
          },
        })
      );

      const parsed = safeParseJson(response.text, 'resume analysis');
      res.json(parsed);
    } catch (err) {
      handleApiError(res, err, 'Failed to analyze resume.');
    }
  });

  /* ---------------- ATS TAILORED RESUME BUILDER ---------------- */
  router.post('/resume/tailor', async (req: Request, res: Response) => {
    try {
      const { profile, targetRole, jobDescription, sourceResumeText } = req.body as {
        profile?: Record<string, string>;
        targetRole?: string;
        jobDescription?: string;
        sourceResumeText?: string;
      };

      const ai = getAiClient();
      const prompt = `Build a clean, ATS-optimized, single-column tailored resume JSON using the candidate's real background.
Target Role: ${targetRole || profile?.targetRole || 'Software Engineer'}
${jobDescription ? `Target Job Description:\n${jobDescription}\n` : ''}
Candidate Profile:
${JSON.stringify(profile || {}, null, 2)}
${sourceResumeText ? `\nAdditional Resume Source Text:\n${sourceResumeText}` : ''}

Instructions:
- Preserve truthful candidate details (name, email, phone, education, links) from profile or source text.
- Rewrite the professional summary and experience bullets to highlight impact, strong action verbs, and relevant keywords for "${targetRole || profile?.targetRole || 'the target role'}".
- Organize technical and domain skills into 2-4 crisp skillGroups.
- Keep bullets concise, scannable, and metric-oriented.`;

      const response = await withModelFallback((model) =>
        ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                fullName: { type: Type.STRING },
                headline: { type: Type.STRING },
                email: { type: Type.STRING },
                phone: { type: Type.STRING },
                location: { type: Type.STRING },
                linkedin: { type: Type.STRING },
                portfolio: { type: Type.STRING },
                summary: { type: Type.STRING },
                skillGroups: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      category: { type: Type.STRING },
                      items: { type: Type.ARRAY, items: { type: Type.STRING } },
                    },
                    required: ['category', 'items'],
                  },
                },
                experience: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      role: { type: Type.STRING },
                      company: { type: Type.STRING },
                      period: { type: Type.STRING },
                      bullets: { type: Type.ARRAY, items: { type: Type.STRING } },
                    },
                    required: ['role', 'company', 'period', 'bullets'],
                  },
                },
                projects: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      name: { type: Type.STRING },
                      stack: { type: Type.STRING },
                      impact: { type: Type.STRING },
                    },
                    required: ['name', 'stack', 'impact'],
                  },
                },
                education: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      degree: { type: Type.STRING },
                      institution: { type: Type.STRING },
                      period: { type: Type.STRING },
                    },
                    required: ['degree', 'institution', 'period'],
                  },
                },
                certifications: { type: Type.ARRAY, items: { type: Type.STRING } },
              },
              required: [
                'fullName',
                'headline',
                'email',
                'phone',
                'location',
                'linkedin',
                'portfolio',
                'summary',
                'skillGroups',
                'experience',
                'projects',
                'education',
                'certifications',
              ],
            },
          },
        })
      );

      const parsed = safeParseJson(response.text, 'tailored resume');
      res.json(parsed);
    } catch (err) {
      handleApiError(res, err, 'Failed to generate tailored resume.');
    }
  });

  /* ---------------- CAREER EXPLORER & MARKET INTELLIGENCE ---------------- */
  router.post('/career/analyze', async (req: Request, res: Response) => {
    try {
      const { targetRole, currentRole, skills, experienceYears } = req.body as {
        targetRole?: string;
        currentRole?: string;
        skills?: string;
        experienceYears?: string;
      };

      if (!targetRole || !targetRole.trim()) {
        res.status(400).json({ error: 'Please specify a target role.' });
        return;
      }

      const ai = getAiClient();
      const prompt = `Provide realistic, current career intelligence and transition planning for a candidate targeting "${targetRole.trim()}".
Candidate current role: ${currentRole || 'Software Developer'}
Candidate experience: ${experienceYears || '1-3 years'}
Candidate skills: ${skills || 'Python, SQL, REST APIs'}

Requirements:
- matchPct (0-100): honest overlap between candidate's skills and target role.
- ladder: 4 progressive career stages from Entry/Transition to Staff/Principal.
- salaryRange: realistic global/USD or dual-market compensation band with units and context (e.g. "$115k – $165k USD / ₹18 – 32 LPA").
- marketDemand: concise trend summary (e.g. "High demand (+22% YoY)").
- openPositionsEstimate: realistic market footprint description.
- topCertifications: 3–4 recognized industry certifications.
- recommendedPivots: 3 adjacent high-fit roles with concise tags and rationale.
- highDemandSkills: 6 concrete skills needed for ${targetRole.trim()} with importance ('Critical' | 'High' | 'Supporting') and a practical 2-sentence learningGuide.`;

      const response = await withModelFallback((model) =>
        ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                targetRole: { type: Type.STRING },
                matchPct: { type: Type.INTEGER },
                summary: { type: Type.STRING },
                ladder: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      stage: { type: Type.STRING },
                      title: { type: Type.STRING },
                      yearsRange: { type: Type.STRING },
                      focus: { type: Type.STRING },
                    },
                    required: ['stage', 'title', 'yearsRange', 'focus'],
                  },
                },
                salaryRange: { type: Type.STRING },
                marketDemand: { type: Type.STRING },
                openPositionsEstimate: { type: Type.STRING },
                topCertifications: { type: Type.ARRAY, items: { type: Type.STRING } },
                recommendedPivots: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      title: { type: Type.STRING },
                      tags: { type: Type.STRING },
                      matchPct: { type: Type.INTEGER },
                      reason: { type: Type.STRING },
                    },
                    required: ['title', 'tags', 'matchPct', 'reason'],
                  },
                },
                highDemandSkills: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      name: { type: Type.STRING },
                      category: { type: Type.STRING },
                      importance: { type: Type.STRING },
                      learningGuide: { type: Type.STRING },
                    },
                    required: ['name', 'category', 'importance', 'learningGuide'],
                  },
                },
              },
              required: [
                'targetRole',
                'matchPct',
                'summary',
                'ladder',
                'salaryRange',
                'marketDemand',
                'openPositionsEstimate',
                'topCertifications',
                'recommendedPivots',
                'highDemandSkills',
              ],
            },
          },
        })
      );

      const parsed = safeParseJson(response.text, 'career intelligence');
      res.json(parsed);
    } catch (err) {
      handleApiError(res, err, 'Failed to analyze target career.');
    }
  });

  /* ---------------- DYNAMIC ROADMAP GENERATOR ---------------- */
  router.post('/roadmap/generate', async (req: Request, res: Response) => {
    try {
      const { targetRole, timeframeMonths = 4, currentSkills = '' } = req.body as {
        targetRole?: string;
        timeframeMonths?: number;
        currentSkills?: string;
      };

      if (!targetRole || !targetRole.trim()) {
        res.status(400).json({ error: 'Please specify a target role for the roadmap.' });
        return;
      }

      const months = Math.min(Math.max(Number(timeframeMonths) || 4, 2), 6);
      const ai = getAiClient();
      const prompt = `Create a structured ${months}-month career roadmap to transition into "${targetRole.trim()}".
Candidate's current skills: ${currentSkills || 'General software fundamentals'}.

Generate exactly ${months} sequential phases (one per month). Each phase must include:
- phaseNumber (1 to ${months})
- title (concise milestone title)
- durationLabel (e.g. "Month 1")
- focus (1–2 sentence objective)
- deliverables (4 concrete, checkable weekly deliverables)
- resources (2–3 specific official docs, courses, or books)
- capstoneProject (1 practical hands-on portfolio project)`;

      const response = await withModelFallback((model) =>
        ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                roleTitle: { type: Type.STRING },
                timeframeMonths: { type: Type.INTEGER },
                overview: { type: Type.STRING },
                phases: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      phaseNumber: { type: Type.INTEGER },
                      title: { type: Type.STRING },
                      durationLabel: { type: Type.STRING },
                      focus: { type: Type.STRING },
                      deliverables: { type: Type.ARRAY, items: { type: Type.STRING } },
                      resources: { type: Type.ARRAY, items: { type: Type.STRING } },
                      capstoneProject: { type: Type.STRING },
                    },
                    required: [
                      'phaseNumber',
                      'title',
                      'durationLabel',
                      'focus',
                      'deliverables',
                      'resources',
                      'capstoneProject',
                    ],
                  },
                },
              },
              required: ['roleTitle', 'timeframeMonths', 'overview', 'phases'],
            },
          },
        })
      );

      const parsed = safeParseJson(response.text, 'career roadmap');
      res.json(parsed);
    } catch (err) {
      handleApiError(res, err, 'Failed to generate career roadmap.');
    }
  });

  /* ---------------- MOCK INTERVIEW GENERATOR & EVALUATOR ---------------- */
  router.post('/interview/generate', async (req: Request, res: Response) => {
    try {
      const {
        role,
        difficulty = 'Medium',
        focusType = 'Mixed',
        count = 5,
      } = req.body as {
        role?: string;
        difficulty?: string;
        focusType?: string;
        count?: number;
      };

      if (!role || !role.trim()) {
        res.status(400).json({ error: 'Please specify a target role.' });
        return;
      }

      const qCount = Math.min(Math.max(Number(count) || 5, 3), 10);
      const ai = getAiClient();
      const prompt = `Generate exactly ${qCount} realistic ${difficulty}-level interview questions for a "${role.trim()}" candidate.
Interview focus: ${focusType}.
Each question should test practical depth, architectural reasoning, or behavioral problem-solving.
Provide a concise category label and a 1-sentence interview hint for each question.`;

      const response = await withModelFallback((model) =>
        ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                questions: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      id: { type: Type.STRING },
                      question: { type: Type.STRING },
                      category: { type: Type.STRING },
                      hint: { type: Type.STRING },
                    },
                    required: ['id', 'question', 'category', 'hint'],
                  },
                },
              },
              required: ['questions'],
            },
          },
        })
      );

      const parsed = safeParseJson(response.text, 'interview questions');
      res.json(parsed);
    } catch (err) {
      handleApiError(res, err, 'Failed to generate interview questions.');
    }
  });

  router.post('/interview/evaluate', async (req: Request, res: Response) => {
    try {
      const { role, difficulty, question, answer } = req.body as {
        role?: string;
        difficulty?: string;
        question?: string;
        answer?: string;
      };

      if (!question || !answer || !answer.trim()) {
        res.status(400).json({ error: 'Please provide an answer to evaluate.' });
        return;
      }

      const ai = getAiClient();
      const prompt = `You are a calibrated, fair senior interviewer evaluating a candidate for "${role || 'Software Engineer'}" (${difficulty || 'Medium'} difficulty).

Question:
${question}

Candidate Answer:
${answer.trim()}

Evaluate strictly on technical accuracy, clarity, trade-off awareness, and concrete examples.
- score: integer 0 to 10.
- verdict: short label such as "Strong Hire Signal", "Solid Answer", "Needs Depth", or "Incomplete".
- strengths: 1–3 specific strengths in the candidate's response.
- improvements: 1–3 specific gaps or missing concepts.
- feedback: 2–3 sentences of direct coaching.
- idealAnswer: a concise, high-bar model answer (3–5 sentences).`;

      const response = await withModelFallback((model) =>
        ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                score: { type: Type.INTEGER },
                verdict: { type: Type.STRING },
                strengths: { type: Type.ARRAY, items: { type: Type.STRING } },
                improvements: { type: Type.ARRAY, items: { type: Type.STRING } },
                feedback: { type: Type.STRING },
                idealAnswer: { type: Type.STRING },
              },
              required: ['score', 'verdict', 'strengths', 'improvements', 'feedback', 'idealAnswer'],
            },
          },
        })
      );

      const parsed = safeParseJson(response.text, 'interview evaluation');
      res.json(parsed);
    } catch (err) {
      handleApiError(res, err, 'Failed to evaluate interview answer.');
    }
  });

  /* ---------------- SKILL GAP ANALYTICS INSIGHTS ---------------- */
  router.post('/analytics/insights', async (req: Request, res: Response) => {
    try {
      const { targetRole, skills } = req.body as {
        targetRole?: string;
        skills?: { name: string; score: number; benchmark: number }[];
      };

      if (!skills || !skills.length) {
        res.status(400).json({ error: 'No skills provided for analysis.' });
        return;
      }

      const ai = getAiClient();
      const prompt = `Analyze this candidate's self-assessed skills versus target role benchmarks for "${targetRole || 'Cloud Engineer'}":
${JSON.stringify(skills, null, 2)}

Compute overallReadinessPct (0-100), write a crisp executiveSummary (2-3 sentences), identify the top priorityGaps (skills where score < benchmark, or areas needing polish) with concrete actionPlan and realistic estimatedWeeks, and provide 3 quickWins for this week.`;

      const response = await withModelFallback((model) =>
        ai.models.generateContent({
          model,
          contents: prompt,
          config: {
            responseMimeType: 'application/json',
            responseSchema: {
              type: Type.OBJECT,
              properties: {
                overallReadinessPct: { type: Type.INTEGER },
                executiveSummary: { type: Type.STRING },
                priorityGaps: {
                  type: Type.ARRAY,
                  items: {
                    type: Type.OBJECT,
                    properties: {
                      skill: { type: Type.STRING },
                      gap: { type: Type.INTEGER },
                      actionPlan: { type: Type.STRING },
                      estimatedWeeks: { type: Type.INTEGER },
                    },
                    required: ['skill', 'gap', 'actionPlan', 'estimatedWeeks'],
                  },
                },
                quickWins: { type: Type.ARRAY, items: { type: Type.STRING } },
              },
              required: ['overallReadinessPct', 'executiveSummary', 'priorityGaps', 'quickWins'],
            },
          },
        })
      );

      const parsed = safeParseJson(response.text, 'skill gap insights');
      res.json(parsed);
    } catch (err) {
      handleApiError(res, err, 'Failed to generate skill gap insights.');
    }
  });

  app.use(['/api', '/.netlify/functions/api'], router);

  return app;
}
