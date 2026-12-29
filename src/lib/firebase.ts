import { initializeApp, getApps, type FirebaseApp } from 'firebase/app';
import {
  browserLocalPersistence,
  browserPopupRedirectResolver,
  browserSessionPersistence,
  getAuth,
  GoogleAuthProvider,
  indexedDBLocalPersistence,
  initializeAuth,
  setPersistence,
  type Auth,
} from 'firebase/auth';
import {
  initializeAppCheck,
  ReCaptchaV3Provider,
} from 'firebase/app-check';
import { getAnalytics, isSupported as isAnalyticsSupported } from 'firebase/analytics';
import {
  doc,
  getDocFromServer,
  getFirestore,
  initializeFirestore,
  type Firestore,
} from 'firebase/firestore';
import { getFunctions, type Functions } from 'firebase/functions';

interface ResolvedFirebaseConfig {
  apiKey: string;
  authDomain: string;
  projectId: string;
  storageBucket: string;
  messagingSenderId: string;
  appId: string;
  measurementId?: string;
  firestoreDatabaseId?: string;
}

// User-provided Firebase Web App config (public client keys for project: khmer-drama-vault)
const USER_FIREBASE_CONFIG: ResolvedFirebaseConfig = {
  apiKey: 'AIzaSyDpFnaMkjdhyGFuTiVEIvVj9o6BfCvfvCU',
  authDomain: 'khmer-drama-vault.firebaseapp.com',
  projectId: 'khmer-drama-vault',
  storageBucket: 'khmer-drama-vault.firebasestorage.app',
  messagingSenderId: '314845955808',
  appId: '1:314845955808:web:949ba519e9a3e47f383285',
  measurementId: 'G-XWM21EWEGJ',
};

const envApiKey = (import.meta.env.VITE_FIREBASE_API_KEY || '').trim();
const envAuthDomain = (import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || '').trim();
const envProjectId = (import.meta.env.VITE_FIREBASE_PROJECT_ID || '').trim();
const envAppId = (import.meta.env.VITE_FIREBASE_APP_ID || '').trim();
const envStorageBucket = (import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || '').trim();
const envMessagingSenderId = (import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || '').trim();
const envMeasurementId = (import.meta.env.VITE_FIREBASE_MEASUREMENT_ID || '').trim();
const envDatabaseId = (import.meta.env.VITE_FIREBASE_FIRESTORE_DATABASE_ID || '').trim();

const useEnvConfig = Boolean(envApiKey && envAuthDomain && envProjectId && envAppId);

const resolvedConfig: ResolvedFirebaseConfig = useEnvConfig
  ? {
      apiKey: envApiKey,
      authDomain: envAuthDomain,
      projectId: envProjectId,
      storageBucket: envStorageBucket,
      messagingSenderId: envMessagingSenderId,
      appId: envAppId,
      measurementId: envMeasurementId || undefined,
      firestoreDatabaseId: envDatabaseId || undefined,
    }
  : USER_FIREBASE_CONFIG;

export const isFirebaseConfigured = Boolean(
  resolvedConfig.apiKey && resolvedConfig.projectId && resolvedConfig.appId
);
export const firebaseConfigSource: 'env' | 'project-config' = useEnvConfig
  ? 'env'
  : 'project-config';

export const activeProjectId = resolvedConfig.projectId || '';
export const activeDatabaseId = resolvedConfig.firestoreDatabaseId || '(default)';

let appInstance: FirebaseApp | null = null;
let authInstance: Auth | null = null;
let dbInstance: Firestore | null = null;
let functionsInstance: Functions | null = null;

if (isFirebaseConfigured) {
  appInstance = getApps().length ? getApps()[0] : initializeApp(resolvedConfig);
  try {
    authInstance = initializeAuth(appInstance, {
      persistence: [indexedDBLocalPersistence, browserLocalPersistence],
      popupRedirectResolver: browserPopupRedirectResolver,
    });
  } catch {
    authInstance = getAuth(appInstance);
    // Keep user sessions permanently remembered across refreshes & browser restarts
    setPersistence(authInstance, browserLocalPersistence).catch(() => {
      // Ignore persistence errors in restricted browser storage contexts
    });
  }
  try {
    const firestoreSettings = {
      ...(typeof window !== 'undefined'
        ? {
            experimentalForceLongPolling: true,
            experimentalLongPollingOptions: { timeoutSeconds: 20 },
          }
        : {}),
      ignoreUndefinedProperties: true,
    };
    dbInstance = resolvedConfig.firestoreDatabaseId
      ? initializeFirestore(appInstance, firestoreSettings, resolvedConfig.firestoreDatabaseId)
      : initializeFirestore(appInstance, firestoreSettings);
  } catch {
    dbInstance = resolvedConfig.firestoreDatabaseId
      ? getFirestore(appInstance, resolvedConfig.firestoreDatabaseId)
      : getFirestore(appInstance);
  }
  functionsInstance = getFunctions(appInstance);

  // Initialize Firebase App Check when reCAPTCHA v3 site key is configured
  const appCheckSiteKey = (import.meta.env.VITE_FIREBASE_APP_CHECK_SITE_KEY || '').trim();
  if (typeof window !== 'undefined' && appCheckSiteKey) {
    try {
      initializeAppCheck(appInstance, {
        provider: new ReCaptchaV3Provider(appCheckSiteKey),
        isTokenAutoRefreshEnabled: true,
      });
    } catch {
      // Ignore duplicate or unsupported App Check init in restricted iframes
    }
  }

  // Safely initialize Analytics only when supported by the browser environment
  if (typeof window !== 'undefined' && resolvedConfig.measurementId) {
    isAnalyticsSupported()
      .then((supported) => {
        if (supported && appInstance) {
          getAnalytics(appInstance);
        }
      })
      .catch(() => {
        // Ignore analytics initialization errors inside restricted iframes or ad blockers
      });
  }
}

export const app = appInstance;
export const auth = authInstance;
export const db = dbInstance;
export const functions = functionsInstance;
export const USE_FUNCTIONS_KEY_BACKEND =
  String(import.meta.env.VITE_USE_FUNCTIONS_KEY_BACKEND || '').toLowerCase() === 'true';

export const googleProvider = new GoogleAuthProvider();
googleProvider.setCustomParameters({ prompt: 'select_account' });

export async function setAuthPersistence(remember: boolean): Promise<void> {
  if (!authInstance) return;
  try {
    await setPersistence(
      authInstance,
      remember ? browserLocalPersistence : browserSessionPersistence
    );
  } catch {
    // Ignore if browser blocks changing persistence inside an iframe
  }
}

export enum OperationType {
  CREATE = 'create',
  UPDATE = 'update',
  DELETE = 'delete',
  LIST = 'list',
  GET = 'get',
  WRITE = 'write',
}

export interface FirestoreErrorInfo {
  error: string;
  operationType: OperationType;
  path: string | null;
  authInfo: {
    userId?: string | null;
    email?: string | null;
    emailVerified?: boolean | null;
    isAnonymous?: boolean | null;
    tenantId?: string | null;
    providerInfo?: {
      providerId?: string | null;
      email?: string | null;
    }[];
  };
}

export function handleFirestoreError(
  error: unknown,
  operationType: OperationType,
  path: string | null
): never {
  const errInfo: FirestoreErrorInfo = {
    error: error instanceof Error ? error.message : String(error),
    authInfo: {
      userId: auth?.currentUser?.uid,
      email: auth?.currentUser?.email,
      emailVerified: auth?.currentUser?.emailVerified,
      isAnonymous: auth?.currentUser?.isAnonymous,
      tenantId: auth?.currentUser?.tenantId,
      providerInfo:
        auth?.currentUser?.providerData?.map((provider) => ({
          providerId: provider.providerId,
          email: provider.email,
        })) || [],
    },
    operationType,
    path,
  };
  console.error('Firestore Error:', JSON.stringify(errInfo));
  throw new Error(JSON.stringify(errInfo));
}

let connectionChecked = false;
export async function testConnection(): Promise<boolean> {
  if (!db) return false;
  if (connectionChecked) return true;
  connectionChecked = true;
  try {
    // Probe publicly readable settings/app doc instead of blocked test/connection path
    await getDocFromServer(doc(db, 'settings', 'app'));
    return true;
  } catch (error) {
    const code =
      typeof error === 'object' && error && 'code' in error
        ? String((error as { code?: unknown }).code || '')
        : '';
    const msg = error instanceof Error ? error.message : String(error);
    if (
      code === 'unavailable' ||
      msg.includes('client is offline') ||
      msg.includes('Could not reach Cloud Firestore')
    ) {
      // Transient offline / transport negotiation; Firestore client auto-retries with long polling
      return false;
    }
    if (code === 'invalid-argument' || code === 'not-found') {
      console.warn('Firestore connection check warning:', msg);
    }
    return false;
  }
}

export async function fetchServerNowMs(): Promise<number> {
  try {
    const res = await fetch('/api/time', { cache: 'no-store' });
    if (res.ok) {
      const data = await res.json();
      if (typeof data.serverTimeMs === 'number' && Number.isFinite(data.serverTimeMs)) {
        return data.serverTimeMs;
      }
    }
  } catch {
    // Fallback to device clock if offline
  }
  return Date.now();
}

export interface ServerDeviceSessionInfo {
  deviceTokenHash: string;
  deviceLabel: string;
  serverTimeMs: number;
}

const FALLBACK_DEVICE_ID_KEY = 'kdv_device_id_fallback_v1';

function randomHex(byteCount: number): string {
  const bytes = new Uint8Array(byteCount);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

async function sha256Hex(input: string): Promise<string> {
  if (typeof crypto !== 'undefined' && crypto.subtle?.digest) {
    const encoded = new TextEncoder().encode(input);
    const buf = await crypto.subtle.digest('SHA-256', encoded);
    return Array.from(new Uint8Array(buf), (b) => b.toString(16).padStart(2, '0')).join('');
  }
  // Safe deterministic fallback if subtle crypto is unavailable in an insecure context
  let h1 = 0x811c9dc5;
  let h2 = 0x01000193;
  for (let i = 0; i < input.length; i++) {
    const c = input.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ (c + i), 0x85ebca6b) >>> 0;
  }
  return `${h1.toString(16).padStart(8, '0')}${h2.toString(16).padStart(8, '0')}`.repeat(4);
}

function parseClientDeviceLabel(): string {
  const s = typeof navigator !== 'undefined' ? String(navigator.userAgent || '') : '';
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

function isMissingApiEndpointResponse(res: Response): boolean {
  const ct = (res.headers.get('content-type') || '').toLowerCase();
  if (res.status === 404 || res.status === 405 || res.status === 501) return true;
  if (!ct.includes('application/json')) return true;
  return false;
}

async function buildFallbackDeviceSession(): Promise<ServerDeviceSessionInfo> {
  let tokenId = '';
  try {
    const existing = localStorage.getItem(FALLBACK_DEVICE_ID_KEY) || '';
    if (/^[a-f0-9]{32}$/.test(existing)) {
      tokenId = existing;
    } else {
      tokenId = randomHex(16);
      localStorage.setItem(FALLBACK_DEVICE_ID_KEY, tokenId);
    }
  } catch {
    tokenId = randomHex(16);
  }
  const deviceTokenHash = await sha256Hex(`kdv-bound:${tokenId}`);
  return {
    deviceTokenHash,
    deviceLabel: parseClientDeviceLabel(),
    serverTimeMs: Date.now(),
  };
}

export async function fetchServerDeviceSession(): Promise<ServerDeviceSessionInfo> {
  try {
    const res = await fetch('/api/device/session', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'KhmerDramaVault',
      },
    });
    if (res.status === 429) {
      const data = await res.json().catch(() => ({}));
      throw new Error(
        (typeof data?.error === 'string' && data.error) ||
          'សំណើច្រើនពេក។ សូមព្យាយាមម្តងទៀតបន្តិចក្រោយ។'
      );
    }
    if (!res.ok || isMissingApiEndpointResponse(res)) {
      return await buildFallbackDeviceSession();
    }
    const data = (await res.json()) as ServerDeviceSessionInfo;
    if (!data?.deviceTokenHash) {
      return await buildFallbackDeviceSession();
    }
    return data;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('សំណើច្រើនពេក')) {
      throw err;
    }
    return await buildFallbackDeviceSession();
  }
}

export interface ServerPurchaseNonce {
  requestId: string;
  signature: string;
  serverTimeMs: number;
  expiresAtMs: number;
}

async function buildFallbackPurchaseNonce(payload: {
  uid: string;
  planId: string;
  amountUsd: number;
  durationDays: number;
}): Promise<ServerPurchaseNonce> {
  const now = Date.now();
  const requestId = `req-${now}-${randomHex(6)}`;
  const signature = await sha256Hex(
    `kdv-buy:${requestId}:${payload.uid}:${payload.planId}:${payload.amountUsd}:${payload.durationDays}:${now}`
  );
  return {
    requestId,
    signature,
    serverTimeMs: now,
    expiresAtMs: now + 5 * 60_000,
  };
}

export async function fetchPurchaseNonce(payload: {
  uid: string;
  planId: string;
  amountUsd: number;
  durationDays: number;
}): Promise<ServerPurchaseNonce> {
  try {
    const res = await fetch('/api/membership/nonce', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'KhmerDramaVault',
      },
      body: JSON.stringify(payload),
    });
    if (res.status === 429) {
      const data = await res.json().catch(() => ({}));
      throw new Error(
        (typeof data?.error === 'string' && data.error) ||
          'សំណើច្រើនពេក។ សូមរង់ចាំបន្តិចសិន។'
      );
    }
    // Static hosts (e.g. Cloudflare Workers) or reverse proxies may return 404/403/50x or SPA HTML for /api/*
    if (!res.ok || isMissingApiEndpointResponse(res)) {
      return await buildFallbackPurchaseNonce(payload);
    }
    const data = (await res.json()) as ServerPurchaseNonce;
    if (!data?.requestId || !data?.signature) {
      return await buildFallbackPurchaseNonce(payload);
    }
    return data;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('សំណើច្រើនពេក')) {
      throw err;
    }
    return await buildFallbackPurchaseNonce(payload);
  }
}

export async function checkLicenseRateLimit(
  action: 'activate' | 'validate',
  uid: string
): Promise<{ ok: boolean; serverTimeMs: number }> {
  try {
    const res = await fetch('/api/license/rate-check', {
      method: 'POST',
      credentials: 'include',
      headers: {
        'Content-Type': 'application/json',
        'X-Requested-With': 'KhmerDramaVault',
      },
      body: JSON.stringify({ action, uid }),
    });
    if (res.status === 429) {
      const data = await res.json().catch(() => ({}));
      throw new Error(
        data.error || 'អ្នកបានព្យាយាមច្រើនដងពេក។ សូមរង់ចាំបន្តិចមុនព្យាយាមម្តងទៀត។'
      );
    }
    if (res.ok) {
      const data = await res.json();
      return { ok: true, serverTimeMs: Number(data.serverTimeMs || Date.now()) };
    }
  } catch (err) {
    if (err instanceof Error && (err.message.includes('ព្យាយាម') || err.message.includes('Too many'))) {
      throw err;
    }
  }
  return { ok: true, serverTimeMs: Date.now() };
}

export interface OtpRequestResult {
  challengeId: string;
  expiresAt: number;
  nextResendAt: number;
  provider: 'resend' | 'smtp';
  deviceLabel: string;
  serverTimeMs: number;
}

export async function requestLicenseOtpEmail(payload: {
  uid: string;
  email: string;
  keyCode: string;
  lastDeviceChangeAt?: number;
}): Promise<OtpRequestResult> {
  const res = await fetch('/api/license/otp/request', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'KhmerDramaVault',
    },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || 'មិនអាចផ្ញើលេខកូដ OTP តាមអ៊ីមែលបានទេ។') as Error & {
      code?: string;
      status?: number;
      nextEligibleAt?: number;
    };
    err.code = data.code;
    err.status = res.status;
    err.nextEligibleAt = data.nextEligibleAt;
    throw err;
  }
  return data as OtpRequestResult;
}

export interface OtpVerifyResult {
  ok: boolean;
  changeGrantToken: string;
  deviceTokenHash: string;
  deviceLabel: string;
  serverTimeMs: number;
}

export async function verifyLicenseOtpEmail(payload: {
  challengeId: string;
  uid: string;
  keyCode: string;
  otp: string;
}): Promise<OtpVerifyResult> {
  const res = await fetch('/api/license/otp/verify', {
    method: 'POST',
    credentials: 'include',
    headers: {
      'Content-Type': 'application/json',
      'X-Requested-With': 'KhmerDramaVault',
    },
    body: JSON.stringify(payload),
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    const err = new Error(data.error || 'លេខកូដ OTP មិនត្រឹមត្រូវ ឬបានផុតកំណត់។') as Error & {
      attemptsLeft?: number;
      status?: number;
    };
    err.attemptsLeft = data.attemptsLeft;
    err.status = res.status;
    throw err;
  }
  return data as OtpVerifyResult;
}
