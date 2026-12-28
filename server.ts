import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import { GoogleGenAI } from '@google/genai';

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';

// Ephemeral CSPRNG fallback when DEVICE_SESSION_SECRET is not set in environment.
const DEVICE_SECRET =
  (process.env.DEVICE_SESSION_SECRET || '').trim() || crypto.randomBytes(32).toString('hex');

const DEVICE_COOKIE_NAME = 'kdv_device_sid';

const ai = new GoogleGenAI({
  apiKey: process.env.GEMINI_API_KEY,
  httpOptions: { headers: { 'User-Agent': 'aistudio-build' } },
});

const ALLOWED_IMAGE_MIMES = new Set([
  'image/jpeg',
  'image/jpg',
  'image/png',
  'image/webp',
]);

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  const parts = cookieHeader.split(';');
  for (const part of parts) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const key = part.slice(0, idx).trim();
    const val = part.slice(idx + 1).trim();
    try {
      out[key] = decodeURIComponent(val);
    } catch {
      out[key] = val;
    }
  }
  return out;
}

function signHmac(payload: string): string {
  return crypto.createHmac('sha256', DEVICE_SECRET).update(payload).digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

function parseDeviceLabel(ua: string | undefined): string {
  const s = String(ua || '');
  let browser = 'Browser';
  if (/Edg\//i.test(s)) browser = 'Edge';
  else if (/Chrome\//i.test(s) && !/Chromium/i.test(s)) browser = 'Chrome';
  else if (/Firefox\//i.test(s)) browser = 'Firefox';
  else if (/Safari\//i.test(s) && !/Chrome\//i.test(s)) browser = 'Safari';

  let os = 'Device';
  if (/iPhone/i.test(s)) os = 'iPhone';
  else if (/iPad/i.test(s)) os = 'iPad';
  else if (/Android/i.test(s)) os = 'Android';
  else if (/Windows/i.test(s)) os = 'Windows';
  else if (/Macintosh|Mac OS X/i.test(s)) os = 'macOS';
  else if (/Linux/i.test(s)) os = 'Linux';

  return `${browser} · ${os}`;
}

function verifySameOriginOrHeader(req: Request): boolean {
  const requestedWith = String(req.headers['x-requested-with'] || '');
  if (requestedWith === 'KhmerDramaVault') return true;
  const origin = req.headers.origin;
  const host = (req.headers['x-forwarded-host'] || req.headers.host || '') as string;
  if (!origin || !host) return false;
  try {
    return new URL(origin).host === host.split(',')[0].trim();
  } catch {
    return false;
  }
}

// Track recently issued nonces to block immediate replay attacks on the server node.
const issuedNonces = new Map<string, number>();

function pruneNonces(nowMs: number) {
  for (const [key, exp] of issuedNonces.entries()) {
    if (exp <= nowMs) issuedNonces.delete(key);
  }
}

async function createServer() {
  const app = express();
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '6mb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.json({
      status: 'ok',
      hasGeminiKey: Boolean(process.env.GEMINI_API_KEY),
      serverTimeMs: Date.now(),
    });
  });

  app.get('/api/time', (_req: Request, res: Response) => {
    res.set('Cache-Control', 'no-store');
    res.json({ serverTimeMs: Date.now() });
  });

  // Server-issued opaque HttpOnly device session cookie + SHA-256 hash for one-device binding.
  // Clearing localStorage alone does not mint a new device identity while the server cookie persists.
  app.post('/api/device/session', (req: Request, res: Response) => {
    if (!verifySameOriginOrHeader(req)) {
      res.status(403).json({ error: 'Invalid request origin.' });
      return;
    }

    res.set('Cache-Control', 'no-store');
    const cookies = parseCookies(req.headers.cookie);
    const existingRaw = cookies[DEVICE_COOKIE_NAME] || '';
    let tokenId = '';

    if (existingRaw.includes('.')) {
      const [candidateId, candidateSig] = existingRaw.split('.');
      if (candidateId && candidateSig && /^[a-f0-9]{32}$/.test(candidateId)) {
        const expectedSig = signHmac(`dev:${candidateId}`);
        if (safeEqualHex(candidateSig, expectedSig)) {
          tokenId = candidateId;
        }
      }
    }

    if (!tokenId) {
      tokenId = crypto.randomBytes(16).toString('hex');
      const sig = signHmac(`dev:${tokenId}`);
      const cookieVal = `${tokenId}.${sig}`;
      res.cookie(DEVICE_COOKIE_NAME, cookieVal, {
        httpOnly: true,
        secure: true,
        sameSite: 'none',
        partitioned: true,
        maxAge: 365 * 24 * 60 * 60 * 1000,
        path: '/',
      });
    }

    const deviceTokenHash = crypto
      .createHash('sha256')
      .update(`kdv-bound:${tokenId}`)
      .digest('hex');

    res.json({
      deviceTokenHash,
      deviceLabel: parseDeviceLabel(req.headers['user-agent']),
      serverTimeMs: Date.now(),
    });
  });

  // Issues a short-lived HMAC-signed idempotency nonce bound to { uid, planId, amountUsd, durationDays }.
  // Blocks duplicate clicks, stale client clocks, and replay attempts inside atomic membership purchases.
  app.post('/api/membership/nonce', (req: Request, res: Response) => {
    if (!verifySameOriginOrHeader(req)) {
      res.status(403).json({ error: 'Invalid request origin.' });
      return;
    }

    res.set('Cache-Control', 'no-store');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const uid = typeof body.uid === 'string' ? body.uid.trim() : '';
    const planId = typeof body.planId === 'string' ? body.planId.trim() : '';
    const amountUsd = Number(body.amountUsd);
    const durationDays = Number(body.durationDays);

    if (
      !/^[a-zA-Z0-9_-]{1,128}$/.test(uid) ||
      !/^[a-zA-Z0-9_-]{1,128}$/.test(planId) ||
      !Number.isFinite(amountUsd) ||
      amountUsd <= 0 ||
      amountUsd > 5000 ||
      !Number.isFinite(durationDays) ||
      durationDays < 1 ||
      durationDays > 3650
    ) {
      res.status(400).json({ error: 'Invalid purchase nonce parameters.' });
      return;
    }

    const nowMs = Date.now();
    pruneNonces(nowMs);
    const expiresAtMs = nowMs + 2 * 60 * 1000;
    const rand = crypto.randomBytes(12).toString('hex');
    const requestId = `pur_${nowMs}_${rand}`;
    const canonical = `${requestId}:${uid}:${planId}:${amountUsd.toFixed(2)}:${Math.round(durationDays)}:${expiresAtMs}`;
    const signature = signHmac(canonical);
    issuedNonces.set(requestId, expiresAtMs);

    res.json({
      requestId,
      signature,
      serverTimeMs: nowMs,
      expiresAtMs,
    });
  });

  // Server-side Gemini Auto-Title endpoint (NO Google Drive API key used anywhere)
  app.post('/api/gemini/auto-title', async (req: Request, res: Response) => {
    if (!process.env.GEMINI_API_KEY) {
      res.status(500).json({
        error: 'មិនទាន់មាន GEMINI_API_KEY នៅលើម៉ាស៊ីនមេទេ។ សូមពិនិត្យ Settings > Secrets។',
      });
      return;
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const linkText = typeof body.linkText === 'string' ? body.linkText.trim().slice(0, 1000) : '';
    const rawImageData = typeof body.imageData === 'string' ? body.imageData.trim() : '';
    const rawMime = typeof body.imageMimeType === 'string' ? body.imageMimeType.trim().toLowerCase() : '';

    if (!linkText && !rawImageData) {
      res.status(400).json({
        error: 'សូមបញ្ចូលតំណ Google Drive ឬផ្ទុករូបភាព Thumbnail ជាមុនសិន។',
      });
      return;
    }

    const promptText = [
      'You are an editorial curator for a Cambodian cinema streaming app called Khmer Drama Vault.',
      'Analyze the provided drama folder link text/filename/notes and/or poster thumbnail image.',
      'Produce a clean, natural Khmer drama title, an English subtitle/title, a concise 1-2 word Khmer genre tag (e.g. មនោសញ្ចេតនា, ស៊ើបអង្កេត, ប្រវត្តិសាស្ត្រ, ក្បាច់គុន, គ្រួសារ, ភ័យរន្ធត់), and a short 1-sentence Khmer synopsis.',
      'Clean up messy Google Drive filenames, underscores, quality tags (1080p, FullHD, Copy of, Ep01-20), or brackets.',
      linkText ? `Link / Text hint: ${linkText}` : 'No text hint provided; rely on the attached poster image.',
    ].join('\n');

    const inputBlocks: Array<
      | { type: 'text'; text: string }
      | { type: 'image'; mime_type: string; data: string }
    > = [];

    if (rawImageData) {
      const cleanedData = rawImageData.includes(',')
        ? rawImageData.slice(rawImageData.indexOf(',') + 1)
        : rawImageData;
      const mimeType = ALLOWED_IMAGE_MIMES.has(rawMime) ? rawMime : 'image/jpeg';
      if (cleanedData.length > 0 && cleanedData.length <= 5_500_000) {
        inputBlocks.push({
          type: 'image',
          mime_type: mimeType === 'image/jpg' ? 'image/jpeg' : mimeType,
          data: cleanedData,
        });
      }
    }

    inputBlocks.push({ type: 'text', text: promptText });

    try {
      const interaction = await ai.interactions.create({
        model: 'gemini-helium',
        input: inputBlocks.length === 1 ? promptText : inputBlocks,
        system_instruction:
          'Respond strictly in valid JSON matching the requested schema. Use natural, refined Cambodian Khmer script.',
        generation_config: { thinking_level: 'low' },
        store: false,
        response_format: {
          type: 'text',
          mime_type: 'application/json',
          schema: {
            type: 'object',
            properties: {
              khmerTitle: {
                type: 'string',
                description: 'Clean drama title in Khmer script (concise, max 60 chars).',
              },
              englishTitle: {
                type: 'string',
                description: 'Clean English title or romanized title (max 60 chars).',
              },
              genreTag: {
                type: 'string',
                description: 'Short Khmer genre tag (1-2 words).',
              },
              synopsis: {
                type: 'string',
                description: 'Short one-sentence Khmer synopsis (max 180 chars).',
              },
            },
            required: ['khmerTitle', 'englishTitle', 'genreTag', 'synopsis'],
          },
        },
      });

      const rawText = interaction.output_text?.trim();
      if (!rawText) {
        res.status(502).json({ error: 'Gemini មិនបានបញ្ជូនលទ្ធផលត្រឡប់មកវិញទេ។' });
        return;
      }

      const parsed = JSON.parse(rawText);
      res.json({
        khmerTitle: String(parsed.khmerTitle || '').slice(0, 80),
        englishTitle: String(parsed.englishTitle || '').slice(0, 80),
        genreTag: String(parsed.genreTag || '').slice(0, 40),
        synopsis: String(parsed.synopsis || '').slice(0, 220),
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : 'Gemini request failed';
      console.error('Gemini auto-title error:', message);
      res.status(502).json({
        error: `មិនអាចបង្កើតចំណងជើងដោយ AI បានទេ៖ ${message}`,
      });
    }
  });

  if (!isProduction) {
    const { createServer: createViteServer } = await import('vite');
    const vite = await createViteServer({
      server: { middlewareMode: true },
      appType: 'spa',
    });
    app.use(vite.middlewares);
  } else {
    const distDir = path.resolve(process.cwd(), 'dist');
    const indexHtmlPath = path.join(distDir, 'index.html');
    app.use(express.static(distDir));
    app.get('*', (_req: Request, res: Response) => {
      if (fs.existsSync(indexHtmlPath)) {
        res.sendFile(indexHtmlPath);
      } else {
        res.status(404).send('Build output not found. Run npm run build first.');
      }
    });
  }

  app.listen(PORT, '0.0.0.0', () => {
    console.log(`Khmer Drama Vault server running on http://localhost:${PORT}`);
  });
}

createServer().catch((err) => {
  console.error('Server startup failed:', err);
  process.exit(1);
});
