import 'dotenv/config';
import express, { type Request, type Response } from 'express';
import crypto from 'crypto';
import path from 'path';
import fs from 'fs';
import nodemailer from 'nodemailer';
import { GoogleGenAI } from '@google/genai';

const PORT = Number(process.env.PORT || 3000);
const isProduction = process.env.NODE_ENV === 'production';
const DAY_MS = 24 * 60 * 60 * 1000;
const DEVICE_CHANGE_COOLDOWN_MS = 30 * DAY_MS;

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

// Sliding-window rate limiter (IP + UID/Key buckets)
const rateBuckets = new Map<string, number[]>();

function getClientIp(req: Request): string {
  const fwd = String(req.headers['x-forwarded-for'] || '');
  if (fwd) return fwd.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

function checkRateLimit(
  bucketKey: string,
  maxHits: number,
  windowMs: number,
  nowMs = Date.now()
): { allowed: boolean; retryAfterSec: number; remaining: number } {
  const cutoff = nowMs - windowMs;
  const hits = (rateBuckets.get(bucketKey) || []).filter((ts) => ts > cutoff);
  if (hits.length >= maxHits) {
    const oldest = hits[0] || nowMs;
    const retryAfterSec = Math.max(1, Math.ceil((oldest + windowMs - nowMs) / 1000));
    rateBuckets.set(bucketKey, hits);
    return { allowed: false, retryAfterSec, remaining: 0 };
  }
  hits.push(nowMs);
  rateBuckets.set(bucketKey, hits);
  if (rateBuckets.size > 5000) {
    for (const [k, arr] of rateBuckets.entries()) {
      const pruned = arr.filter((ts) => ts > cutoff);
      if (pruned.length === 0) rateBuckets.delete(k);
      else rateBuckets.set(k, pruned);
    }
  }
  return { allowed: true, retryAfterSec: 0, remaining: Math.max(0, maxHits - hits.length) };
}

// Ephemeral hashed Email OTP challenge store (mirrored with Firestore keyDeviceOtps in Cloud Functions)
interface ServerOtpChallenge {
  challengeId: string;
  uid: string;
  keyCode: string;
  otpHash: string;
  salt: string;
  targetDeviceHash: string;
  targetDeviceLabel: string;
  attempts: number;
  maxAttempts: number;
  expiresAtMs: number;
  consumed: boolean;
  createdAtMs: number;
}
const otpChallenges = new Map<string, ServerOtpChallenge>();

function pruneOtpChallenges(nowMs: number) {
  for (const [id, ch] of otpChallenges.entries()) {
    if (ch.expiresAtMs <= nowMs - 60_000) otpChallenges.delete(id);
  }
}

function readOrMintDeviceCookie(req: Request, res: Response): {
  deviceTokenHash: string;
  deviceLabel: string;
} {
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
    res.cookie(DEVICE_COOKIE_NAME, `${tokenId}.${sig}`, {
      httpOnly: true,
      secure: true,
      sameSite: 'none',
      partitioned: true,
      maxAge: 365 * DAY_MS,
      path: '/',
    });
  }

  const deviceTokenHash = crypto
    .createHash('sha256')
    .update(`kdv-bound:${tokenId}`)
    .digest('hex');

  return {
    deviceTokenHash,
    deviceLabel: parseDeviceLabel(req.headers['user-agent']),
  };
}

function getEmailProvider(): 'resend' | 'smtp' | 'none' {
  if ((process.env.RESEND_API_KEY || '').trim()) return 'resend';
  if (
    (process.env.SMTP_HOST || '').trim() &&
    (process.env.SMTP_USER || '').trim() &&
    (process.env.SMTP_PASS || '').trim()
  ) {
    return 'smtp';
  }
  return 'none';
}

async function sendOtpEmail(params: {
  toEmail: string;
  otpCode: string;
  keyCode: string;
  deviceLabel: string;
}): Promise<{ delivered: boolean; provider: 'resend' | 'smtp' | 'none'; error?: string }> {
  const provider = getEmailProvider();
  const fromEmail = (process.env.OTP_FROM_EMAIL || 'Khmer Drama Vault <no-reply@khmerdramavault.app>').trim();
  const subject = 'Khmer Drama Vault — Device Change Verification Code';
  const html = `
    <div style="font-family:Arial,sans-serif;max-width:480px;margin:0 auto;padding:24px;background:#090A0D;color:#F4F1EA;border-radius:12px;">
      <h2 style="color:#D4A24C;margin:0 0 12px;">Device Change Verification</h2>
      <p style="font-size:14px;line-height:1.5;color:#d6d3cb;">
        We received a request to move your License Key (<strong style="font-family:monospace;">${params.keyCode}</strong>) to a new device: <strong>${params.deviceLabel}</strong>.
      </p>
      <div style="margin:20px 0;padding:16px;text-align:center;background:#111318;border:1px solid #D4A24C;border-radius:10px;">
        <span style="font-family:monospace;font-size:32px;letter-spacing:8px;font-weight:bold;color:#D4A24C;">${params.otpCode}</span>
      </div>
      <p style="font-size:12px;color:#9A9890;">
        This code expires in 5 minutes and allows one device change per rolling 30 days. If you did not request this, ignore this email and keep your account safe.
      </p>
    </div>
  `;

  if (provider === 'resend') {
    try {
      const apiKey = (process.env.RESEND_API_KEY || '').trim();
      const resp = await fetch('https://api.resend.com/emails', {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${apiKey}`,
          'Content-Type': 'application/json',
        },
        body: JSON.stringify({
          from: fromEmail,
          to: [params.toEmail],
          subject,
          html,
        }),
      });
      if (!resp.ok) {
        const text = await resp.text().catch(() => '');
        return { delivered: false, provider: 'resend', error: `Resend HTTP ${resp.status}: ${text.slice(0, 120)}` };
      }
      return { delivered: true, provider: 'resend' };
    } catch (err) {
      return { delivered: false, provider: 'resend', error: err instanceof Error ? err.message : 'Resend send failed' };
    }
  }

  if (provider === 'smtp') {
    try {
      const host = (process.env.SMTP_HOST || '').trim();
      const port = Number(process.env.SMTP_PORT || 587);
      const secure = String(process.env.SMTP_SECURE || '').toLowerCase() === 'true' || port === 465;
      const user = (process.env.SMTP_USER || '').trim();
      const pass = (process.env.SMTP_PASS || '').trim();
      const transporter = nodemailer.createTransport({
        host,
        port,
        secure,
        auth: { user, pass },
      });
      await transporter.sendMail({
        from: fromEmail,
        to: params.toEmail,
        subject,
        html,
      });
      return { delivered: true, provider: 'smtp' };
    } catch (err) {
      return { delivered: false, provider: 'smtp', error: err instanceof Error ? err.message : 'SMTP send failed' };
    }
  }

  return {
    delivered: false,
    provider: 'none',
    error: 'Email OTP provider is not configured (set RESEND_API_KEY or SMTP_* secrets on server).',
  };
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

    const ip = getClientIp(req);
    const rl = checkRateLimit(`dev:${ip}`, 60, 60_000);
    if (!rl.allowed) {
      res.status(429).json({
        error: 'សំណើច្រើនពេក។ សូមព្យាយាមម្តងទៀតបន្តិចក្រោយ។',
        retryAfterSec: rl.retryAfterSec,
      });
      return;
    }

    res.set('Cache-Control', 'no-store');
    const { deviceTokenHash, deviceLabel } = readOrMintDeviceCookie(req, res);

    res.json({
      deviceTokenHash,
      deviceLabel,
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

    const ip = getClientIp(req);
    const rl = checkRateLimit(`nonce:${ip}`, 20, 60_000);
    if (!rl.allowed) {
      res.status(429).json({
        error: 'សំណើច្រើនពេក។ សូមរង់ចាំបន្តិចសិន។',
        retryAfterSec: rl.retryAfterSec,
      });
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

  // Rate-limit gate for License Key activation & validation attempts (anti brute-force)
  app.post('/api/license/rate-check', (req: Request, res: Response) => {
    if (!verifySameOriginOrHeader(req)) {
      res.status(403).json({ error: 'Invalid request origin.' });
      return;
    }
    res.set('Cache-Control', 'no-store');
    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const action = body.action === 'activate' ? 'activate' : 'validate';
    const uid = typeof body.uid === 'string' ? body.uid.trim().slice(0, 128) : 'anon';
    const ip = getClientIp(req);

    const maxHits = action === 'activate' ? 5 : 30;
    const windowMs = action === 'activate' ? 10 * 60_000 : 60_000;
    const ipCheck = checkRateLimit(`key:${action}:ip:${ip}`, maxHits, windowMs);
    const uidCheck = checkRateLimit(`key:${action}:uid:${uid}`, maxHits, windowMs);

    if (!ipCheck.allowed || !uidCheck.allowed) {
      const retryAfterSec = Math.max(ipCheck.retryAfterSec, uidCheck.retryAfterSec);
      res.status(429).json({
        error:
          action === 'activate'
            ? `អ្នកបានសាកល្បងបញ្ចូល Key ច្រើនដងពេក។ សូមរង់ចាំ ${retryAfterSec} វិនាទី។`
            : 'សំណើផ្ទៀងផ្ទាត់ Key ច្រើនពេក។ សូមរង់ចាំបន្តិច។',
        retryAfterSec,
      });
      return;
    }

    res.json({
      allowed: true,
      remaining: Math.min(ipCheck.remaining, uidCheck.remaining),
      serverTimeMs: Date.now(),
    });
  });

  // Request Email OTP for rolling 30-day License Key device transfer (Resend API or SMTP)
  app.post('/api/license/otp/request', async (req: Request, res: Response) => {
    if (!verifySameOriginOrHeader(req)) {
      res.status(403).json({ error: 'Invalid request origin.' });
      return;
    }
    res.set('Cache-Control', 'no-store');

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const uid = typeof body.uid === 'string' ? body.uid.trim() : '';
    const email = typeof body.email === 'string' ? body.email.trim().toLowerCase() : '';
    const keyCode = typeof body.keyCode === 'string' ? body.keyCode.trim().toUpperCase() : '';
    const lastDeviceChangeAt = Number(body.lastDeviceChangeAt || 0);

    if (
      !/^[a-zA-Z0-9_-]{1,128}$/.test(uid) ||
      !/^[^@\s]+@[^@\s]+\.[^@\s]+$/.test(email) ||
      keyCode.length < 4 ||
      keyCode.length > 64
    ) {
      res.status(400).json({ error: 'ព័ត៌មានស្នើសុំ OTP មិនត្រឹមត្រូវទេ។' });
      return;
    }

    const nowMs = Date.now();
    if (lastDeviceChangeAt > 0 && nowMs - lastDeviceChangeAt < DEVICE_CHANGE_COOLDOWN_MS) {
      const nextEligibleAt = lastDeviceChangeAt + DEVICE_CHANGE_COOLDOWN_MS;
      const daysLeft = Math.max(1, Math.ceil((nextEligibleAt - nowMs) / DAY_MS));
      res.status(429).json({
        error: `អ្នកអាចប្តូរឧបករណ៍បានតែ 1 ដងរៀងរាល់ 30 ថ្ងៃប៉ុណ្ណោះ។ សល់ ${daysLeft} ថ្ងៃទៀត។`,
        nextEligibleAt,
      });
      return;
    }

    const ip = getClientIp(req);
    const resendGap = checkRateLimit(`otp:gap:${uid}:${keyCode}`, 1, 60_000, nowMs);
    if (!resendGap.allowed) {
      res.status(429).json({
        error: `សូមរង់ចាំ ${resendGap.retryAfterSec} វិនាទី មុនពេលផ្ញើ OTP ម្តងទៀត។`,
        retryAfterSec: resendGap.retryAfterSec,
      });
      return;
    }

    const hourlyLimit = checkRateLimit(`otp:hr:${ip}:${uid}`, 5, 60 * 60_000, nowMs);
    if (!hourlyLimit.allowed) {
      res.status(429).json({
        error: 'អ្នកបានស្នើ OTP ច្រើនពេកក្នុងរយៈពេល 1 ម៉ោង។ សូមព្យាយាមម្តងទៀតពេលក្រោយ។',
        retryAfterSec: hourlyLimit.retryAfterSec,
      });
      return;
    }

    const { deviceTokenHash, deviceLabel } = readOrMintDeviceCookie(req, res);
    const otpCode = String(crypto.randomInt(100000, 1000000));
    const salt = crypto.randomBytes(16).toString('hex');
    const otpHash = signHmac(`otp:${salt}:${uid}:${keyCode}:${otpCode}`);
    const challengeId = `otp_${nowMs}_${crypto.randomBytes(10).toString('hex')}`;
    const expiresAtMs = nowMs + 5 * 60_000;

    const sendRes = await sendOtpEmail({
      toEmail: email,
      otpCode,
      keyCode,
      deviceLabel,
    });

    if (!sendRes.delivered) {
      res.status(sendRes.provider === 'none' ? 503 : 502).json({
        error:
          sendRes.provider === 'none'
            ? 'មិនទាន់បានកំណត់ Email OTP Provider (Resend ឬ SMTP) នៅលើម៉ាស៊ីនមេទេ។ សូមទាក់ទង Admin ដើម្បី Reset Device ឬកំណត់ RESEND_API_KEY / SMTP_*។'
            : `មិនអាចផ្ញើ Email OTP បានទេ៖ ${sendRes.error || 'Provider error'}`,
        provider: sendRes.provider,
      });
      return;
    }

    pruneOtpChallenges(nowMs);
    otpChallenges.set(challengeId, {
      challengeId,
      uid,
      keyCode,
      otpHash,
      salt,
      targetDeviceHash: deviceTokenHash,
      targetDeviceLabel: deviceLabel,
      attempts: 0,
      maxAttempts: 5,
      expiresAtMs,
      consumed: false,
      createdAtMs: nowMs,
    });

    res.json({
      challengeId,
      expiresAtMs,
      nextResendAtMs: nowMs + 60_000,
      provider: sendRes.provider,
      maskedEmail: email.replace(/(^.).*(@.*$)/, '$1***$2'),
      serverTimeMs: nowMs,
    });
  });

  // Verify Email OTP and issue short-lived signed device change grant
  app.post('/api/license/otp/verify', (req: Request, res: Response) => {
    if (!verifySameOriginOrHeader(req)) {
      res.status(403).json({ error: 'Invalid request origin.' });
      return;
    }
    res.set('Cache-Control', 'no-store');

    const ip = getClientIp(req);
    const ipRl = checkRateLimit(`otp:verify:${ip}`, 15, 10 * 60_000);
    if (!ipRl.allowed) {
      res.status(429).json({
        error: 'អ្នកបានសាកល្បងផ្ទៀងផ្ទាត់ OTP ច្រើនពេក។ សូមរង់ចាំបន្តិច។',
        retryAfterSec: ipRl.retryAfterSec,
      });
      return;
    }

    const body = req.body && typeof req.body === 'object' ? req.body : {};
    const challengeId = typeof body.challengeId === 'string' ? body.challengeId.trim() : '';
    const uid = typeof body.uid === 'string' ? body.uid.trim() : '';
    const keyCode = typeof body.keyCode === 'string' ? body.keyCode.trim().toUpperCase() : '';
    const otp = typeof body.otp === 'string' ? body.otp.trim() : '';

    if (!challengeId || !uid || !keyCode || !/^\d{6}$/.test(otp)) {
      res.status(400).json({ error: 'សូមបញ្ចូលលេខកូដ OTP 6 ខ្ទង់ឱ្យបានត្រឹមត្រូវ។' });
      return;
    }

    const ch = otpChallenges.get(challengeId);
    const nowMs = Date.now();
    if (!ch || ch.uid !== uid || ch.keyCode !== keyCode) {
      res.status(404).json({ error: 'រកមិនឃើញសំណើ OTP នេះទេ។ សូមផ្ញើកូដថ្មី។' });
      return;
    }
    if (ch.consumed) {
      res.status(409).json({ error: 'កូដ OTP នេះត្រូវបានប្រើរួចហើយ។' });
      return;
    }
    if (nowMs > ch.expiresAtMs) {
      otpChallenges.delete(challengeId);
      res.status(410).json({ error: 'កូដ OTP បានផុតកំណត់ហើយ។ សូមស្នើកូដថ្មី។' });
      return;
    }
    if (ch.attempts >= ch.maxAttempts) {
      otpChallenges.delete(challengeId);
      res.status(429).json({ error: 'អ្នកបានបញ្ចូលកូដខុសលើស 5 ដង។ សូមស្នើកូដថ្មី។' });
      return;
    }

    const candidateHash = signHmac(`otp:${ch.salt}:${uid}:${keyCode}:${otp}`);
    if (!safeEqualHex(candidateHash, ch.otpHash)) {
      ch.attempts += 1;
      const left = Math.max(0, ch.maxAttempts - ch.attempts);
      res.status(400).json({
        error: left > 0 ? `កូដ OTP មិនត្រឹមត្រូវ។ នៅសល់ឱកាស ${left} ដង។` : 'កូដ OTP ខុសលើសកំណត់។ សូមស្នើកូដថ្មី។',
        attemptsLeft: left,
      });
      return;
    }

    ch.consumed = true;
    otpChallenges.delete(challengeId);

    const { deviceTokenHash, deviceLabel } = readOrMintDeviceCookie(req, res);
    const changeGrantToken = signHmac(
      `grant:${challengeId}:${uid}:${keyCode}:${deviceTokenHash}:${nowMs}`
    );

    res.json({
      verified: true,
      challengeId,
      deviceTokenHash,
      deviceLabel,
      changeGrantToken,
      serverTimeMs: nowMs,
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
