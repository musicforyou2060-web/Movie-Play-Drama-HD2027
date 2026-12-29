import {
  Timestamp,
  collection,
  deleteDoc,
  doc,
  getDoc,
  runTransaction,
  setDoc,
  updateDoc,
} from 'firebase/firestore';
import { httpsCallable } from 'firebase/functions';
import type { User } from 'firebase/auth';
import type {
  ActivityLog,
  AppSettings,
  DeviceBindingState,
  DeviceSession,
  DramaFolder,
  LicenseKey,
  MembershipStatus,
  PaymentSubmission,
  PricingPlan,
  PurchaseRequestRecord,
  UserProfile,
  WalletTransaction,
} from '../types/vault';
import {
  OperationType,
  USE_FUNCTIONS_KEY_BACKEND,
  checkLicenseRateLimit,
  db,
  fetchPurchaseNonce,
  fetchServerDeviceSession,
  fetchServerNowMs,
  functions,
  handleFirestoreError,
  requestLicenseOtpEmail,
  verifyLicenseOtpEmail,
} from './firebase';
import { createSafeId, generateInviteCode, generateLicenseKey } from './driveUtils';

const DAY_MS = 24 * 60 * 60 * 1000;
export const DEVICE_CHANGE_COOLDOWN_MS = 30 * DAY_MS;

function requireDb() {
  if (!db) {
    throw new Error('Firebase មិនទាន់បានកំណត់រចនាសម្ព័ន្ធទេ។ សូមពិនិត្យ .env ឬ firebase-applet-config.json។');
  }
  return db;
}

export function isTransientFirestoreOfflineError(err: unknown): boolean {
  const code =
    typeof err === 'object' && err && 'code' in err
      ? String((err as { code?: unknown }).code || '')
      : '';
  const msg = err instanceof Error ? err.message : String(err);
  return (
    code === 'unavailable' ||
    msg.includes('client is offline') ||
    msg.includes('Could not reach Cloud Firestore') ||
    msg.includes('network-request-failed')
  );
}

async function waitMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function ensureUserProfile(
  user: User,
  opts?: { displayName?: string; referredBy?: string }
): Promise<UserProfile> {
  const firestore = requireDb();
  const ref = doc(firestore, 'users', user.uid);
  const serverNow = Math.max(await fetchServerNowMs(), Timestamp.now().toMillis());
  const retryDelays = [900, 2000, 3500];

  for (let attempt = 0; attempt <= retryDelays.length; attempt++) {
    try {
      const snap = await getDoc(ref);
      if (snap.exists()) {
        const existing = snap.data() as UserProfile;
        // Only update harmless heartbeat field (never touch role, walletBalance, expiresAt, banned)
        await updateDoc(ref, {
          lastSeenAt: serverNow,
          ...(existing.referredBy || !opts?.referredBy ? {} : { referredBy: opts.referredBy }),
        }).catch(() => {});
        return existing;
      }

      // Anti-escalation guarantee: every new account ALWAYS starts as USER with balance 0 and expiresAt 0
      const profile: UserProfile = {
        uid: user.uid,
        email: user.email || '',
        displayName: (
          opts?.displayName ||
          user.displayName ||
          user.email?.split('@')[0] ||
          'សមាជិក'
        ).slice(0, 80),
        role: 'USER',
        walletBalance: 0,
        expiresAt: 0,
        banned: false,
        inviteCode: generateInviteCode(user.uid),
        referredBy: (opts?.referredBy || '').slice(0, 64),
        createdAt: serverNow,
        lastSeenAt: serverNow,
      };

      await setDoc(ref, profile);
      return profile;
    } catch (err) {
      if (isTransientFirestoreOfflineError(err) && attempt < retryDelays.length) {
        await waitMs(retryDelays[attempt]);
        continue;
      }
      if (isTransientFirestoreOfflineError(err)) {
        // Re-throw raw transient offline error so callers can wait cleanly for live onSnapshot reconnect
        throw err;
      }
      handleFirestoreError(err, OperationType.WRITE, `users/${user.uid}`);
    }
  }

  throw new Error('Failed to connect to Cloud Firestore.');
}

export async function writeActivityLog(
  actorEmail: string,
  action: string,
  category: ActivityLog['category']
): Promise<void> {
  if (!db) return;
  const log: ActivityLog = {
    id: createSafeId('log'),
    actorEmail: actorEmail.slice(0, 160),
    action: action.slice(0, 240),
    category,
    createdAt: Timestamp.now().toMillis(),
  };
  await setDoc(doc(db, 'activityLogs', log.id), log).catch(() => {});
}

export async function submitPaymentDoc(payload: {
  user: UserProfile;
  type: 'PLAN' | 'TOPUP';
  plan?: PricingPlan;
  amountUsd: number;
  txRef: string;
  receiptDataUrl: string;
}): Promise<PaymentSubmission> {
  const firestore = requireDb();
  const serverNow = await fetchServerNowMs();
  const id = createSafeId('pay');

  const docData: PaymentSubmission = {
    id,
    uid: payload.user.uid,
    userEmail: payload.user.email,
    type: payload.type,
    planId: payload.plan?.id || '',
    planName: payload.plan?.name || '',
    durationDays: payload.plan?.durationDays || 0,
    amountUsd: Number(payload.amountUsd),
    txRef: payload.txRef.trim().slice(0, 120),
    receiptDataUrl: payload.receiptDataUrl || '',
    status: 'PENDING',
    generatedKey: '',
    createdAt: serverNow,
    processedAt: 0,
  };

  try {
    await setDoc(doc(firestore, 'payments', id), docData);
    return docData;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `payments/${id}`);
  }
}

/**
 * Atomic Approve Payment -> Auto Key Generator OR Atomic Wallet Top-Up
 */
export async function approvePaymentTx(
  adminEmail: string,
  paymentId: string
): Promise<{ generatedKey?: string; type: 'PLAN' | 'TOPUP'; amountUsd: number; userEmail: string }> {
  const firestore = requireDb();
  const serverNow = Math.max(await fetchServerNowMs(), Timestamp.now().toMillis());
  const payRef = doc(firestore, 'payments', paymentId);

  try {
    const result = await runTransaction(firestore, async (tx) => {
      const paySnap = await tx.get(payRef);
      if (!paySnap.exists()) {
        throw new Error('រកមិនឃើញសំណើបង់ប្រាក់នេះទេ។');
      }
      const pay = paySnap.data() as PaymentSubmission;
      if (pay.status !== 'PENDING') {
        throw new Error('សំណើបង់ប្រាក់នេះត្រូវបានដំណើរការរួចហើយ។');
      }

      if (pay.type === 'TOPUP') {
        const userRef = doc(firestore, 'users', pay.uid);
        const userSnap = await tx.get(userRef);
        if (!userSnap.exists()) {
          throw new Error('រកមិនឃើញគណនីអ្នកប្រើនេះទេ។');
        }
        const userData = userSnap.data() as UserProfile;
        const nextBalance = Number((Number(userData.walletBalance || 0) + Number(pay.amountUsd)).toFixed(2));

        tx.update(userRef, { walletBalance: nextBalance });
        tx.update(payRef, { status: 'APPROVED', processedAt: serverNow });

        const txId = createSafeId('tx');
        const walletTx: WalletTransaction = {
          id: txId,
          uid: pay.uid,
          userEmail: pay.userEmail,
          kind: 'TOPUP',
          amountUsd: Number(pay.amountUsd),
          note: `បញ្ចូលលុយតាម KHQR (${pay.txRef})`,
          createdAt: serverNow,
        };
        tx.set(doc(firestore, 'transactions', txId), walletTx);

        return { type: 'TOPUP' as const, amountUsd: pay.amountUsd, userEmail: pay.userEmail };
      }

      // PLAN purchase -> generate unique key matched to plan duration
      const days = Math.max(1, Number(pay.durationDays || 30));
      const keyCode = generateLicenseKey(days);
      const keyRef = doc(firestore, 'keys', keyCode);

      const newKey: LicenseKey = {
        keyCode,
        durationDays: days,
        planId: pay.planId || '',
        planName: pay.planName || `កញ្ចប់ ${days} ថ្ងៃ`,
        status: 'UNUSED',
        issuedToUid: pay.uid,
        issuedToEmail: pay.userEmail,
        redeemedByUid: '',
        redeemedByEmail: '',
        createdAt: serverNow,
        redeemedAt: 0,
        expiresAt: 0,
      };

      tx.set(keyRef, newKey);
      tx.update(payRef, {
        status: 'APPROVED',
        generatedKey: keyCode,
        processedAt: serverNow,
      });

      return {
        type: 'PLAN' as const,
        generatedKey: keyCode,
        amountUsd: pay.amountUsd,
        userEmail: pay.userEmail,
      };
    });

    await writeActivityLog(
      adminEmail,
      result.generatedKey
        ? `បានអនុម័ត ${result.userEmail} → បង្កើត Key ${result.generatedKey}`
        : `បានអនុម័តបញ្ចូលលុយ $${result.amountUsd.toFixed(2)} របស់ ${result.userEmail}`,
      'payment'
    );

    return result;
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('រកមិនឃើញ')) throw err;
    if (err instanceof Error && err.message.startsWith('សំណើ')) throw err;
    handleFirestoreError(err, OperationType.WRITE, `payments/${paymentId}`);
  }
}

export async function rejectPaymentTx(adminEmail: string, paymentId: string): Promise<void> {
  const firestore = requireDb();
  const serverNow = await fetchServerNowMs();
  try {
    await updateDoc(doc(firestore, 'payments', paymentId), {
      status: 'REJECTED',
      processedAt: serverNow,
    });
    await writeActivityLog(adminEmail, `បានបដិសេធសំណើបង់ប្រាក់ ${paymentId}`, 'payment');
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `payments/${paymentId}`);
  }
}

/**
 * Atomic License Key Activation — ONE KEY = ONE ACCOUNT = ONE ACTIVE DEVICE
 * Enforces server-side rate limiting, server-issued HttpOnly device session binding,
 * and optional Cloud Functions backend when VITE_USE_FUNCTIONS_KEY_BACKEND=true.
 */
export async function redeemKeyTx(
  user: UserProfile,
  rawCode: string
): Promise<{ durationDays: number; expiresAt: number; keyCode: string; boundDeviceLabel: string }> {
  const firestore = requireDb();
  const keyCode = rawCode.trim().toUpperCase();
  if (!keyCode || keyCode.length < 4) {
    throw new Error('សូមបញ្ចូល License Key ឱ្យបានត្រឹមត្រូវ។');
  }

  // Server-side sliding-window rate limit check (5/10min per IP & UID)
  await checkLicenseRateLimit('activate', user.uid);

  // Server-backed device session hash (HttpOnly cookie)
  const deviceSession = await fetchServerDeviceSession();
  const serverNow = Math.max(deviceSession.serverTimeMs, Timestamp.now().toMillis());
  const deviceLabel = deviceSession.deviceLabel.slice(0, 80);

  if (USE_FUNCTIONS_KEY_BACKEND && functions) {
    const activateFn = httpsCallable<
      { keyCode: string; deviceTokenHash: string; deviceLabel: string },
      { keyCode: string; durationDays: number; expiresAt: number; boundDeviceLabel: string }
    >(functions, 'activateLicenseKey');
    const resp = await activateFn({
      keyCode,
      deviceTokenHash: deviceSession.deviceTokenHash,
      deviceLabel,
    });
    return resp.data;
  }

  const keyRef = doc(firestore, 'keys', keyCode);
  const userRef = doc(firestore, 'users', user.uid);
  const sessionRef = doc(firestore, 'deviceSessions', user.uid);

  try {
    return await runTransaction(firestore, async (tx) => {
      const [keySnap, userSnap, sessionSnap] = await Promise.all([
        tx.get(keyRef),
        tx.get(userRef),
        tx.get(sessionRef),
      ]);
      if (!keySnap.exists()) {
        throw new Error('រកមិនឃើញ License Key នេះទេ។ សូមពិនិត្យម្តងទៀត។');
      }
      if (!userSnap.exists()) {
        throw new Error('រកមិនឃើញគណនីអ្នកប្រើទេ។');
      }

      const keyData = keySnap.data() as LicenseKey;
      const userData = userSnap.data() as UserProfile;

      if (userData.banned) {
        throw new Error('គណនីរបស់អ្នកត្រូវបានផ្អាកបណ្ដោះអាសន្ន។');
      }
      if (keyData.status === 'REVOKED') {
        throw new Error('Key នេះត្រូវបានដកហូត (REVOKED)។');
      }
      if (keyData.status === 'SUSPENDED') {
        throw new Error('Key នេះត្រូវបានផ្អាកបណ្ដោះអាសន្ន (SUSPENDED)។');
      }
      if (keyData.status !== 'UNUSED') {
        throw new Error('Key នេះត្រូវបានប្រើរួចហើយ។');
      }

      // Enforce one account = one active device consistency on activation
      if (
        sessionSnap.exists() &&
        (sessionSnap.data() as DeviceSession).deviceTokenHash !== deviceSession.deviceTokenHash
      ) {
        const boundLbl = (sessionSnap.data() as DeviceSession).deviceLabel || 'ឧបករណ៍ផ្សេង';
        throw new Error(`គណនីរបស់អ្នកបានភ្ជាប់ជាមួយឧបករណ៍ផ្សេង (${boundLbl}) រួចហើយ។`);
      }

      const baseMs = Math.max(serverNow, Number(userData.expiresAt || 0));
      const nextExpiresAt = baseMs + Math.max(1, Number(keyData.durationDays)) * DAY_MS;
      const nextVersion = Math.max(1, Number(keyData.sessionVersion || 0) + 1);

      tx.update(keyRef, {
        status: 'ACTIVE',
        redeemedByUid: user.uid,
        redeemedByEmail: user.email,
        redeemedAt: serverNow,
        expiresAt: nextExpiresAt,
        boundDeviceHash: deviceSession.deviceTokenHash,
        boundDeviceLabel: deviceLabel,
        boundAt: serverNow,
        lastActivityAt: serverNow,
        sessionVersion: nextVersion,
      });

      const prevBoundAt = sessionSnap.exists()
        ? Number((sessionSnap.data() as DeviceSession).boundAt || serverNow)
        : serverNow;
      tx.set(sessionRef, {
        uid: user.uid,
        deviceTokenHash: deviceSession.deviceTokenHash,
        deviceLabel,
        boundAt: prevBoundAt,
        lastSeenAt: serverNow,
        sessionVersion: nextVersion,
      } satisfies DeviceSession);

      tx.update(userRef, {
        expiresAt: nextExpiresAt,
        membershipPlanId: keyData.planId || userData.membershipPlanId || '',
        membershipPlanName: keyData.planName || `កញ្ចប់ ${keyData.durationDays} ថ្ងៃ`,
        membershipStartAt:
          Number(userData.expiresAt || 0) > serverNow && userData.membershipStartAt
            ? userData.membershipStartAt
            : serverNow,
        membershipStatus: 'ACTIVE',
        boundDeviceHash: deviceSession.deviceTokenHash,
        boundDeviceLabel: deviceLabel,
        boundAt: prevBoundAt,
        sessionVersion: nextVersion,
        lastSeenAt: serverNow,
      });

      const txId = createSafeId('tx');
      const ledger: WalletTransaction = {
        id: txId,
        uid: user.uid,
        userEmail: user.email,
        kind: 'KEY_REDEEM',
        amountUsd: 0,
        note: `ប្រើ Key ${keyCode} (+${keyData.durationDays} ថ្ងៃ) · ${deviceLabel}`,
        createdAt: serverNow,
      };
      tx.set(doc(firestore, 'transactions', txId), ledger);

      return {
        durationDays: keyData.durationDays,
        expiresAt: nextExpiresAt,
        keyCode,
        boundDeviceLabel: deviceLabel,
      };
    });
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.startsWith('រកមិនឃើញ') ||
        err.message.startsWith('Key') ||
        err.message.startsWith('គណនី') ||
        err.message.startsWith('អ្នកបានព្យាយាម'))
    ) {
      throw err;
    }
    handleFirestoreError(err, OperationType.WRITE, `keys/${keyCode}`);
  }
}

export type KeyDeviceValidationState =
  | 'NO_KEY'
  | 'VALID'
  | 'VALID_AUTO_BOUND'
  | 'DEVICE_MISMATCH'
  | 'KEY_SUSPENDED'
  | 'KEY_REVOKED'
  | 'KEY_EXPIRED';

export interface KeyDeviceValidationResult {
  state: KeyDeviceValidationState;
  activeKey: LicenseKey | null;
  boundDeviceLabel: string;
  boundAt: number;
  nextDeviceChangeAt: number;
  deviceTokenHash: string;
  serverNowMs: number;
}

/**
 * Validates the user's most relevant redeemed License Key against the server-backed device session.
 * Legacy ACTIVE keys without boundDeviceHash are lazily auto-bound on first use (migratedAutoBound: true).
 */
export async function validateUserActiveKeyAndDevice(
  user: UserProfile,
  ownedKeys: LicenseKey[]
): Promise<KeyDeviceValidationResult> {
  const deviceSession = await fetchServerDeviceSession();
  const serverNow = Math.max(deviceSession.serverTimeMs, Timestamp.now().toMillis());
  const deviceLabel = deviceSession.deviceLabel.slice(0, 80);

  if (!ownedKeys.length) {
    return {
      state: 'NO_KEY',
      activeKey: null,
      boundDeviceLabel: '',
      boundAt: 0,
      nextDeviceChangeAt: 0,
      deviceTokenHash: deviceSession.deviceTokenHash,
      serverNowMs: serverNow,
    };
  }

  // Pick the most recent relevant key (prefer ACTIVE, then SUSPENDED, then latest by redeemedAt)
  const sorted = [...ownedKeys].sort((a, b) => (b.redeemedAt || b.createdAt || 0) - (a.redeemedAt || a.createdAt || 0));
  const candidate =
    sorted.find((k) => k.status === 'ACTIVE' && (!k.expiresAt || k.expiresAt > serverNow)) ||
    sorted.find((k) => k.status === 'SUSPENDED') ||
    sorted.find((k) => k.status === 'ACTIVE') ||
    sorted[0];

  if (!candidate) {
    return {
      state: 'NO_KEY',
      activeKey: null,
      boundDeviceLabel: '',
      boundAt: 0,
      nextDeviceChangeAt: 0,
      deviceTokenHash: deviceSession.deviceTokenHash,
      serverNowMs: serverNow,
    };
  }

  // Rate-limit validation calls gently (30/min per IP & UID)
  await checkLicenseRateLimit('validate', user.uid).catch(() => {});

  const lastChange = Number(candidate.lastDeviceChangeAt || 0);
  const nextDeviceChangeAt = lastChange > 0 ? lastChange + DEVICE_CHANGE_COOLDOWN_MS : 0;

  if (USE_FUNCTIONS_KEY_BACKEND && functions) {
    const validateFn = httpsCallable<
      { keyCode: string; deviceTokenHash: string; deviceLabel: string },
      {
        state: KeyDeviceValidationState;
        keyCode: string;
        boundDeviceLabel?: string;
        boundAt?: number;
        nextDeviceChangeAt?: number;
      }
    >(functions, 'validateKeyAndDevice');
    const resp = await validateFn({
      keyCode: candidate.keyCode,
      deviceTokenHash: deviceSession.deviceTokenHash,
      deviceLabel,
    });
    return {
      state: resp.data.state,
      activeKey: candidate,
      boundDeviceLabel: resp.data.boundDeviceLabel || candidate.boundDeviceLabel || '',
      boundAt: resp.data.boundAt || candidate.boundAt || 0,
      nextDeviceChangeAt: resp.data.nextDeviceChangeAt || nextDeviceChangeAt,
      deviceTokenHash: deviceSession.deviceTokenHash,
      serverNowMs: serverNow,
    };
  }

  if (candidate.status === 'SUSPENDED') {
    return {
      state: 'KEY_SUSPENDED',
      activeKey: candidate,
      boundDeviceLabel: candidate.boundDeviceLabel || '',
      boundAt: candidate.boundAt || 0,
      nextDeviceChangeAt,
      deviceTokenHash: deviceSession.deviceTokenHash,
      serverNowMs: serverNow,
    };
  }

  if (candidate.status === 'REVOKED') {
    return {
      state: 'KEY_REVOKED',
      activeKey: candidate,
      boundDeviceLabel: candidate.boundDeviceLabel || '',
      boundAt: candidate.boundAt || 0,
      nextDeviceChangeAt,
      deviceTokenHash: deviceSession.deviceTokenHash,
      serverNowMs: serverNow,
    };
  }

  if (candidate.expiresAt > 0 && candidate.expiresAt <= serverNow) {
    return {
      state: 'KEY_EXPIRED',
      activeKey: candidate,
      boundDeviceLabel: candidate.boundDeviceLabel || '',
      boundAt: candidate.boundAt || 0,
      nextDeviceChangeAt,
      deviceTokenHash: deviceSession.deviceTokenHash,
      serverNowMs: serverNow,
    };
  }

  const firestore = requireDb();
  const keyRef = doc(firestore, 'keys', candidate.keyCode);

  // Legacy migration: auto-bind existing ACTIVE key without boundDeviceHash on next use
  if (!candidate.boundDeviceHash) {
    try {
      const boundResult = await runTransaction(firestore, async (tx) => {
        const snap = await tx.get(keyRef);
        if (!snap.exists()) return { state: 'NO_KEY' as const, label: '', boundAt: 0 };
        const latest = snap.data() as LicenseKey;
        if (!latest.boundDeviceHash) {
          tx.update(keyRef, {
            boundDeviceHash: deviceSession.deviceTokenHash,
            boundDeviceLabel: deviceLabel,
            boundAt: serverNow,
            lastActivityAt: serverNow,
            sessionVersion: Math.max(1, Number(latest.sessionVersion || 0) + 1),
            migratedAutoBound: true,
          });
          return { state: 'VALID_AUTO_BOUND' as const, label: deviceLabel, boundAt: serverNow };
        }
        if (latest.boundDeviceHash === deviceSession.deviceTokenHash) {
          tx.update(keyRef, { lastActivityAt: serverNow, boundDeviceLabel: deviceLabel });
          return {
            state: 'VALID' as const,
            label: deviceLabel,
            boundAt: Number(latest.boundAt || serverNow),
          };
        }
        return {
          state: 'DEVICE_MISMATCH' as const,
          label: latest.boundDeviceLabel || 'ឧបករណ៍ផ្សេង',
          boundAt: Number(latest.boundAt || 0),
        };
      });

      return {
        state: boundResult.state,
        activeKey: {
          ...candidate,
          boundDeviceHash:
            boundResult.state === 'DEVICE_MISMATCH'
              ? candidate.boundDeviceHash
              : deviceSession.deviceTokenHash,
          boundDeviceLabel: boundResult.label,
          boundAt: boundResult.boundAt,
          migratedAutoBound: boundResult.state === 'VALID_AUTO_BOUND' ? true : candidate.migratedAutoBound,
        },
        boundDeviceLabel: boundResult.label,
        boundAt: boundResult.boundAt,
        nextDeviceChangeAt,
        deviceTokenHash: deviceSession.deviceTokenHash,
        serverNowMs: serverNow,
      };
    } catch {
      return {
        state: 'VALID',
        activeKey: candidate,
        boundDeviceLabel: deviceLabel,
        boundAt: serverNow,
        nextDeviceChangeAt,
        deviceTokenHash: deviceSession.deviceTokenHash,
        serverNowMs: serverNow,
      };
    }
  }

  // Already bound to a different device -> reject!
  if (candidate.boundDeviceHash !== deviceSession.deviceTokenHash) {
    return {
      state: 'DEVICE_MISMATCH',
      activeKey: candidate,
      boundDeviceLabel: candidate.boundDeviceLabel || 'ឧបករណ៍ផ្សេង',
      boundAt: Number(candidate.boundAt || 0),
      nextDeviceChangeAt,
      deviceTokenHash: deviceSession.deviceTokenHash,
      serverNowMs: serverNow,
    };
  }

  // Matching device -> gentle heartbeat update (throttle writes to > 2 minutes)
  if (!candidate.lastActivityAt || serverNow - candidate.lastActivityAt > 120_000) {
    updateDoc(keyRef, { lastActivityAt: serverNow, boundDeviceLabel: deviceLabel }).catch(() => {});
  }

  return {
    state: 'VALID',
    activeKey: candidate,
    boundDeviceLabel: deviceLabel,
    boundAt: Number(candidate.boundAt || serverNow),
    nextDeviceChangeAt,
    deviceTokenHash: deviceSession.deviceTokenHash,
    serverNowMs: serverNow,
  };
}

/**
 * Step 1: Request Email OTP for rolling 30-day License Key device change.
 */
export async function requestDeviceChangeOtpAction(payload: {
  uid: string;
  email: string;
  keyCode: string;
  lastDeviceChangeAt?: number;
}): Promise<{
  challengeId: string;
  expiresAt: number;
  nextResendAt: number;
  provider: string;
  deviceLabel: string;
}> {
  if (USE_FUNCTIONS_KEY_BACKEND && functions) {
    const dev = await fetchServerDeviceSession();
    const fn = httpsCallable<
      { keyCode: string; deviceTokenHash: string; deviceLabel: string },
      { challengeId: string; expiresAt: number; provider: string; nextResendAt: number }
    >(functions, 'requestDeviceChangeOtp');
    const resp = await fn({
      keyCode: payload.keyCode.trim().toUpperCase(),
      deviceTokenHash: dev.deviceTokenHash,
      deviceLabel: dev.deviceLabel,
    });
    return { ...resp.data, deviceLabel: dev.deviceLabel };
  }

  return requestLicenseOtpEmail(payload);
}

/**
 * Step 2: Verify Email OTP and atomically transfer bound device on the License Key.
 * Note: Client-direct Firestore rules intentionally block non-admin boundDeviceHash swaps.
 * Full automated transfer activates when Cloud Functions v2 are deployed (VITE_USE_FUNCTIONS_KEY_BACKEND=true).
 */
export async function verifyAndChangeKeyDeviceWithOtp(payload: {
  challengeId: string;
  uid: string;
  keyCode: string;
  otp: string;
}): Promise<{ ok: boolean; boundDeviceLabel: string; nextDeviceChangeAt: number }> {
  if (USE_FUNCTIONS_KEY_BACKEND && functions) {
    const dev = await fetchServerDeviceSession();
    const fn = httpsCallable<
      { challengeId: string; keyCode: string; otp: string; deviceTokenHash: string },
      { ok: boolean; boundDeviceLabel: string; nextDeviceChangeAt: number }
    >(functions, 'verifyDeviceChangeOtp');
    const resp = await fn({
      challengeId: payload.challengeId,
      keyCode: payload.keyCode.trim().toUpperCase(),
      otp: payload.otp.trim(),
      deviceTokenHash: dev.deviceTokenHash,
    });
    return resp.data;
  }

  const verified = await verifyLicenseOtpEmail(payload);
  // Preview/client-only fallback verifies OTP strictly server-side, then requires deployed Cloud Function
  // to rotate boundDeviceHash because firestore.rules forbids client-side device hash replacement.
  if (!verified.ok || !verified.changeGrantToken) {
    throw new Error('ការផ្ទៀងផ្ទាត់ OTP មិនបានសម្រេចទេ។');
  }
  throw new Error(
    'OTP ត្រឹមត្រូវ 100%! ប៉ុន្តែដើម្បីប្ដូរឧបករណ៍ដោយស្វ័យប្រវត្ត និងសុវត្ថិភាពខ្ពស់ សូម Deploy Cloud Functions (VITE_USE_FUNCTIONS_KEY_BACKEND=true) ឬទាក់ទង Admin ដើម្បីចុច Reset Device ជូន។'
  );
}

/**
 * Atomic Account-Based Membership Purchase / Renewal / Extension via Wallet Balance
 * - Fetches short-lived HMAC-signed server nonce (/api/membership/nonce) to prevent replays
 * - Re-reads authoritative plan price & duration from Firestore plans/{planId}
 * - Writes immutable purchaseRequests/{requestId} ledger entry to block double charges
 * - Extends seamlessly when user already has active membership time
 */
export async function buyPlanWithWalletTx(
  user: UserProfile,
  plan: PricingPlan
): Promise<{
  requestId: string;
  nextBalance: number;
  nextExpiresAt: number;
  membershipStartAt: number;
  planName: string;
  durationDays: number;
  isRenewal: boolean;
}> {
  const firestore = requireDb();

  // 1. Obtain trusted server nonce + timestamp
  const nonce = await fetchPurchaseNonce({
    uid: user.uid,
    planId: plan.id,
    amountUsd: Number(plan.priceUsd),
    durationDays: Number(plan.durationDays),
  });
  const serverNow = Math.max(nonce.serverTimeMs, Timestamp.now().toMillis());
  if (serverNow > nonce.expiresAtMs) {
    throw new Error('សំណើទិញបានផុតកំណត់។ សូមព្យាយាមម្តងទៀត។');
  }

  const userRef = doc(firestore, 'users', user.uid);
  const planRef = doc(firestore, 'plans', plan.id);
  const reqRef = doc(firestore, 'purchaseRequests', nonce.requestId);

  try {
    return await runTransaction(firestore, async (tx) => {
      const [reqSnap, userSnap, planSnap] = await Promise.all([
        tx.get(reqRef),
        tx.get(userRef),
        tx.get(planRef),
      ]);

      if (reqSnap.exists()) {
        throw new Error('សំណើទិញនេះត្រូវបានដំណើរការរួចហើយ (Duplicate Request Blocked)។');
      }
      if (!userSnap.exists()) {
        throw new Error('រកមិនឃើញគណនីអ្នកប្រើទេ។');
      }
      if (!planSnap.exists()) {
        throw new Error('រកមិនឃើញកញ្ចប់សមាជិកភាពនេះទេ។');
      }

      const userData = userSnap.data() as UserProfile;
      const planData = planSnap.data() as PricingPlan;

      if (userData.banned) {
        throw new Error('គណនីរបស់អ្នកត្រូវបានផ្អាកបណ្ដោះអាសន្ន។');
      }
      if (planData.active === false) {
        throw new Error('កញ្ចប់សមាជិកភាពនេះត្រូវបានបិទបណ្ដោះអាសន្ន។');
      }

      const authoritativePrice = Number(planData.priceUsd);
      const authoritativeDays = Math.max(1, Math.round(Number(planData.durationDays)));
      if (!Number.isFinite(authoritativePrice) || authoritativePrice <= 0) {
        throw new Error('តម្លៃកញ្ចប់មិនត្រឹមត្រូវទេ។');
      }

      const currentBal = Number(userData.walletBalance || 0);
      if (currentBal < authoritativePrice) {
        throw new Error('សមតុល្យកាបូបលុយមិនគ្រប់គ្រាន់ទេ។ សូមបញ្ចូលលុយបន្ថែម។');
      }

      const prevExpiresAt = Number(userData.expiresAt || 0);
      const isRenewal = prevExpiresAt > serverNow;
      const baseMs = Math.max(serverNow, prevExpiresAt);
      const nextExpiresAt = baseMs + authoritativeDays * DAY_MS;
      const membershipStartAt =
        isRenewal && userData.membershipStartAt && userData.membershipStartAt > 0
          ? userData.membershipStartAt
          : serverNow;
      const nextBalance = Number((currentBal - authoritativePrice).toFixed(2));
      if (nextBalance < 0) {
        throw new Error('សមតុល្យកាបូបលុយមិនអាចតិចជាង $0 បានទេ។');
      }

      // Immutable idempotency ledger record
      const requestRecord: PurchaseRequestRecord = {
        requestId: nonce.requestId,
        uid: user.uid,
        planId: planData.id,
        planName: planData.name.slice(0, 80),
        amountUsd: authoritativePrice,
        durationDays: authoritativeDays,
        previousExpiresAt: prevExpiresAt,
        newExpiresAt: nextExpiresAt,
        nonceSig: nonce.signature,
        createdAt: serverNow,
      };
      tx.set(reqRef, requestRecord);

      tx.update(userRef, {
        walletBalance: nextBalance,
        expiresAt: nextExpiresAt,
        membershipPlanId: planData.id,
        membershipPlanName: planData.name.slice(0, 80),
        membershipStartAt,
        membershipStatus: 'ACTIVE',
        lastSeenAt: serverNow,
      });

      const txId = createSafeId('tx');
      const ledger: WalletTransaction = {
        id: txId,
        uid: user.uid,
        userEmail: user.email,
        kind: 'PLAN_BUY',
        amountUsd: -authoritativePrice,
        note: `${isRenewal ? 'បន្តកញ្ចប់' : 'ទិញកញ្ចប់'} ${planData.name} (+${authoritativeDays} ថ្ងៃ) ពីកាបូបលុយ`,
        createdAt: serverNow,
      };
      tx.set(doc(firestore, 'transactions', txId), ledger);

      return {
        requestId: nonce.requestId,
        nextBalance,
        nextExpiresAt,
        membershipStartAt,
        planName: planData.name,
        durationDays: authoritativeDays,
        isRenewal,
      };
    });
  } catch (err) {
    if (
      err instanceof Error &&
      (err.message.startsWith('សមតុល្យ') ||
        err.message.startsWith('រកមិនឃើញ') ||
        err.message.startsWith('គណនី') ||
        err.message.startsWith('កញ្ចប់') ||
        err.message.startsWith('សំណើ') ||
        err.message.startsWith('តម្លៃ'))
    ) {
      throw err;
    }
    handleFirestoreError(err, OperationType.WRITE, `users/${user.uid}`);
  }
}

export interface DeviceBindingCheckResult {
  state: DeviceBindingState;
  deviceLabel: string;
  boundAt: number;
  deviceTokenHash: string;
}

/**
 * Server-backed One Device Binding
 * Uses HttpOnly SameSite=None cookie token hash issued by POST /api/device/session
 * so clearing localStorage does NOT bypass binding.
 */
export async function bindOrValidateDeviceSession(
  userProfile: UserProfile
): Promise<DeviceBindingCheckResult> {
  if (userProfile.role === 'ADMIN') {
    return {
      state: 'BYPASS_ADMIN',
      deviceLabel: 'Admin Multi-Device Access',
      boundAt: 0,
      deviceTokenHash: '',
    };
  }

  const firestore = requireDb();
  const serverInfo = await fetchServerDeviceSession();
  const serverNow = Math.max(serverInfo.serverTimeMs, Timestamp.now().toMillis());
  const sessionRef = doc(firestore, 'deviceSessions', userProfile.uid);
  const userRef = doc(firestore, 'users', userProfile.uid);

  try {
    return await runTransaction(firestore, async (tx) => {
      const [sessionSnap, userSnap] = await Promise.all([
        tx.get(sessionRef),
        tx.get(userRef),
      ]);
      const userData = userSnap.exists() ? (userSnap.data() as UserProfile) : userProfile;

      if (!sessionSnap.exists()) {
        const nextVersion = Math.max(1, Number(userData.sessionVersion || 0) + 1);
        const newSession: DeviceSession = {
          uid: userProfile.uid,
          deviceTokenHash: serverInfo.deviceTokenHash,
          deviceLabel: serverInfo.deviceLabel.slice(0, 80),
          boundAt: serverNow,
          lastSeenAt: serverNow,
          sessionVersion: nextVersion,
        };
        tx.set(sessionRef, newSession);

        if (!userData.boundDeviceHash) {
          tx.update(userRef, {
            boundDeviceHash: serverInfo.deviceTokenHash,
            boundDeviceLabel: serverInfo.deviceLabel.slice(0, 80),
            boundAt: serverNow,
            sessionVersion: nextVersion,
            lastSeenAt: serverNow,
          });
        }

        return {
          state: 'BOUND_THIS_DEVICE' as const,
          deviceLabel: newSession.deviceLabel,
          boundAt: newSession.boundAt,
          deviceTokenHash: newSession.deviceTokenHash,
        };
      }

      const existingSession = sessionSnap.data() as DeviceSession;
      if (existingSession.deviceTokenHash === serverInfo.deviceTokenHash) {
        tx.update(sessionRef, {
          lastSeenAt: serverNow,
          deviceLabel: serverInfo.deviceLabel.slice(0, 80),
        });
        return {
          state: 'BOUND_THIS_DEVICE' as const,
          deviceLabel: serverInfo.deviceLabel.slice(0, 80),
          boundAt: existingSession.boundAt,
          deviceTokenHash: existingSession.deviceTokenHash,
        };
      }

      return {
        state: 'BLOCKED_OTHER_DEVICE' as const,
        deviceLabel: existingSession.deviceLabel || 'ឧបករណ៍ផ្សេង',
        boundAt: existingSession.boundAt || 0,
        deviceTokenHash: existingSession.deviceTokenHash,
      };
    });
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `deviceSessions/${userProfile.uid}`);
  }
}

/**
 * Admin: Reset / release a user's active one-device binding
 */
export async function resetDeviceBindingAdmin(
  adminEmail: string,
  targetUid: string
): Promise<void> {
  const firestore = requireDb();
  const serverNow = Math.max(await fetchServerNowMs(), Timestamp.now().toMillis());
  const sessionRef = doc(firestore, 'deviceSessions', targetUid);
  const userRef = doc(firestore, 'users', targetUid);

  try {
    await runTransaction(firestore, async (tx) => {
      const [sessionSnap, userSnap] = await Promise.all([
        tx.get(sessionRef),
        tx.get(userRef),
      ]);
      if (sessionSnap.exists()) {
        tx.delete(sessionRef);
      }
      if (userSnap.exists()) {
        const u = userSnap.data() as UserProfile;
        tx.update(userRef, {
          boundDeviceHash: '',
          boundDeviceLabel: '',
          boundAt: 0,
          sessionVersion: Math.max(1, Number(u.sessionVersion || 0) + 1),
          lastSeenAt: serverNow,
        });
      }
    });
    await writeActivityLog(adminEmail, `បានដោះសោឧបករណ៍ (Reset Device) សម្រាប់ ${targetUid}`, 'device');
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `deviceSessions/${targetUid}`);
  }
}

export async function saveFolderDoc(
  adminEmail: string,
  folder: DramaFolder,
  isNew: boolean,
  opts?: { skipLog?: boolean }
): Promise<void> {
  const firestore = requireDb();
  const payload: DramaFolder = {
    ...folder,
    title: folder.title || folder.khmerTitle,
    updatedAt: await fetchServerNowMs(),
  };
  try {
    await setDoc(doc(firestore, 'folders', folder.id), payload);
    if (!opts?.skipLog) {
      await writeActivityLog(
        adminEmail,
        `${isNew ? 'បានបន្ថែម' : 'បានកែប្រែ'}ថតរឿង "${payload.khmerTitle}"`,
        'folder'
      );
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `folders/${folder.id}`);
  }
}

export async function deleteFolderDoc(adminEmail: string, folderId: string, title: string): Promise<void> {
  const firestore = requireDb();
  try {
    await deleteDoc(doc(firestore, 'folders', folderId));
    await writeActivityLog(adminEmail, `បានលុបថតរឿង "${title}"`, 'folder');
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `folders/${folderId}`);
  }
}

export async function savePlanDoc(adminEmail: string, plan: PricingPlan, isNew: boolean): Promise<void> {
  const firestore = requireDb();
  try {
    await setDoc(doc(firestore, 'plans', plan.id), plan);
    await writeActivityLog(adminEmail, `${isNew ? 'បានបន្ថែម' : 'បានកែប្រែ'}កញ្ចប់ "${plan.name}"`, 'settings');
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `plans/${plan.id}`);
  }
}

export async function deletePlanDoc(adminEmail: string, planId: string): Promise<void> {
  const firestore = requireDb();
  try {
    await deleteDoc(doc(firestore, 'plans', planId));
    await writeActivityLog(adminEmail, `បានលុបកញ្ចប់ ${planId}`, 'settings');
  } catch (err) {
    handleFirestoreError(err, OperationType.DELETE, `plans/${planId}`);
  }
}

export async function createManualKeyDoc(
  adminEmail: string,
  planName: string,
  durationDays: number
): Promise<LicenseKey> {
  const firestore = requireDb();
  const serverNow = await fetchServerNowMs();
  const days = Math.max(1, Math.round(durationDays));
  const keyCode = generateLicenseKey(days);
  const newKey: LicenseKey = {
    keyCode,
    durationDays: days,
    planId: '',
    planName: planName || `កញ្ចប់ ${days} ថ្ងៃ`,
    status: 'UNUSED',
    issuedToUid: '',
    issuedToEmail: '',
    redeemedByUid: '',
    redeemedByEmail: '',
    createdAt: serverNow,
    redeemedAt: 0,
    expiresAt: 0,
  };
  try {
    await setDoc(doc(firestore, 'keys', keyCode), newKey);
    await writeActivityLog(adminEmail, `បានបង្កើត Key ${keyCode} (${days} ថ្ងៃ)`, 'key');
    return newKey;
  } catch (err) {
    handleFirestoreError(err, OperationType.CREATE, `keys/${keyCode}`);
  }
}

export async function revokeKeyDoc(adminEmail: string, keyCode: string): Promise<void> {
  return updateKeyStatusAdmin(adminEmail, keyCode, 'REVOKED', 'Revoked by Admin');
}

/**
 * Admin: Change License Key status (ACTIVE / SUSPENDED / REVOKED) with full audit log.
 */
export async function updateKeyStatusAdmin(
  adminEmail: string,
  keyCode: string,
  status: 'ACTIVE' | 'SUSPENDED' | 'REVOKED',
  reason?: string
): Promise<void> {
  const normalizedCode = keyCode.trim().toUpperCase();
  if (USE_FUNCTIONS_KEY_BACKEND && functions) {
    const fn = httpsCallable<
      { keyCode: string; status: string; reason?: string },
      { ok: boolean }
    >(functions, 'adminManageLicenseKey');
    await fn({ keyCode: normalizedCode, status, reason });
    return;
  }

  const firestore = requireDb();
  const serverNow = Math.max(await fetchServerNowMs(), Timestamp.now().toMillis());
  try {
    const patch: Record<string, unknown> = { status };
    if (status === 'SUSPENDED') {
      patch.suspendedAt = serverNow;
      patch.suspendedReason = (reason || 'ផ្អាកដោយ Admin').slice(0, 200);
    } else if (status === 'ACTIVE') {
      patch.suspendedAt = 0;
      patch.suspendedReason = '';
    }
    await updateDoc(doc(firestore, 'keys', normalizedCode), patch);
    await writeActivityLog(
      adminEmail,
      `Admin កំណត់ស្ថានភាព Key ${normalizedCode} → ${status}${reason ? ` (${reason})` : ''}`,
      'key'
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.UPDATE, `keys/${normalizedCode}`);
  }
}

/**
 * Admin: Reset / release device binding on a specific License Key (and synced user device session).
 */
export async function resetKeyDeviceBindingAdmin(
  adminEmail: string,
  keyCode: string,
  clearCooldown = false
): Promise<void> {
  const normalizedCode = keyCode.trim().toUpperCase();
  if (USE_FUNCTIONS_KEY_BACKEND && functions) {
    const fn = httpsCallable<{ keyCode: string; clearCooldown: boolean }, { ok: boolean }>(
      functions,
      'adminResetKeyDevice'
    );
    await fn({ keyCode: normalizedCode, clearCooldown });
    return;
  }

  const firestore = requireDb();
  const serverNow = Math.max(await fetchServerNowMs(), Timestamp.now().toMillis());
  const keyRef = doc(firestore, 'keys', normalizedCode);

  try {
    await runTransaction(firestore, async (tx) => {
      const keySnap = await tx.get(keyRef);
      if (!keySnap.exists()) throw new Error('រកមិនឃើញ License Key នេះទេ។');
      const key = keySnap.data() as LicenseKey;
      const nextVer = Math.max(1, Number(key.sessionVersion || 0) + 1);
      const patch: Record<string, unknown> = {
        boundDeviceHash: '',
        boundDeviceLabel: '',
        boundAt: 0,
        sessionVersion: nextVer,
      };
      if (clearCooldown) {
        patch.lastDeviceChangeAt = 0;
      }
      tx.update(keyRef, patch);

      if (key.redeemedByUid) {
        const sessionRef = doc(firestore, 'deviceSessions', key.redeemedByUid);
        const userRef = doc(firestore, 'users', key.redeemedByUid);
        const [sessionSnap, userSnap] = await Promise.all([
          tx.get(sessionRef),
          tx.get(userRef),
        ]);
        if (sessionSnap.exists()) {
          tx.delete(sessionRef);
        }
        if (userSnap.exists()) {
          tx.update(userRef, {
            boundDeviceHash: '',
            boundDeviceLabel: '',
            boundAt: 0,
            sessionVersion: nextVer,
            lastSeenAt: serverNow,
          });
        }
      }
    });

    await writeActivityLog(
      adminEmail,
      `Admin បាន Reset Device សម្រាប់ Key ${normalizedCode}${clearCooldown ? ' (លុប 30-day cooldown)' : ''}`,
      'device'
    );
  } catch (err) {
    if (err instanceof Error && err.message.startsWith('រកមិនឃើញ')) throw err;
    handleFirestoreError(err, OperationType.WRITE, `keys/${normalizedCode}`);
  }
}

export async function updateUserAdminTx(
  adminEmail: string,
  targetUid: string,
  patch: {
    banned?: boolean;
    addDays?: number;
    revokeTime?: boolean;
    walletDelta?: number;
  }
): Promise<void> {
  const firestore = requireDb();
  const serverNow = Math.max(await fetchServerNowMs(), Timestamp.now().toMillis());
  const userRef = doc(firestore, 'users', targetUid);

  try {
    await runTransaction(firestore, async (tx) => {
      const snap = await tx.get(userRef);
      if (!snap.exists()) throw new Error('រកមិនឃើញគណនីអ្នកប្រើទេ។');
      const u = snap.data() as UserProfile;

      const nextExpiresAt = patch.revokeTime
        ? 0
        : patch.addDays
        ? Math.max(serverNow, Number(u.expiresAt || 0)) + patch.addDays * DAY_MS
        : Number(u.expiresAt || 0);

      const nextBalance = patch.walletDelta
        ? Math.max(0, Number((Number(u.walletBalance || 0) + patch.walletDelta).toFixed(2)))
        : Number(u.walletBalance || 0);

      const nextBanned = typeof patch.banned === 'boolean' ? patch.banned : Boolean(u.banned);
      const nextMembershipStatus: MembershipStatus = nextBanned
        ? 'SUSPENDED'
        : nextExpiresAt > serverNow
        ? 'ACTIVE'
        : nextExpiresAt > 0
        ? 'EXPIRED'
        : 'NONE';

      const membershipStartAt = patch.revokeTime
        ? 0
        : patch.addDays && Number(u.expiresAt || 0) <= serverNow
        ? serverNow
        : Number(u.membershipStartAt || 0);

      tx.update(userRef, {
        banned: nextBanned,
        expiresAt: nextExpiresAt,
        walletBalance: nextBalance,
        membershipStatus: nextMembershipStatus,
        ...(membershipStartAt > 0 || patch.revokeTime ? { membershipStartAt } : {}),
      });

      if (patch.walletDelta) {
        const appliedDelta = Number((nextBalance - Number(u.walletBalance || 0)).toFixed(2));
        if (appliedDelta !== 0) {
          const txId = createSafeId('tx');
          const ledger: WalletTransaction = {
            id: txId,
            uid: targetUid,
            userEmail: u.email,
            kind: 'ADMIN_ADJUST',
            amountUsd: appliedDelta,
            note: `Admin កែសម្រួលសមតុល្យ ${appliedDelta > 0 ? '+' : ''}$${appliedDelta.toFixed(2)}`,
            createdAt: serverNow,
          };
          tx.set(doc(firestore, 'transactions', txId), ledger);
        }
      }
    });

    const summaryParts: string[] = [];
    if (typeof patch.banned === 'boolean') summaryParts.push(patch.banned ? 'ផ្អាកគណនី' : 'បើកគណនីវិញ');
    if (patch.addDays) summaryParts.push(`+${patch.addDays} ថ្ងៃ`);
    if (patch.revokeTime) summaryParts.push('Reset ម៉ោង');
    if (patch.walletDelta) summaryParts.push(`Wallet ${patch.walletDelta > 0 ? '+' : ''}$${patch.walletDelta}`);
    await writeActivityLog(
      adminEmail,
      `បានកែប្រែសិទ្ធិ ${targetUid}${summaryParts.length ? ` (${summaryParts.join(', ')})` : ''}`,
      'user'
    );
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, `users/${targetUid}`);
  }
}

export async function saveSettingsDoc(
  adminEmail: string,
  settings: AppSettings,
  opts?: { skipLog?: boolean }
): Promise<void> {
  const firestore = requireDb();
  const payload: AppSettings = {
    ...settings,
    updatedAt: await fetchServerNowMs(),
  };
  try {
    await setDoc(doc(firestore, 'settings', 'app'), payload);
    if (!opts?.skipLog) {
      await writeActivityLog(adminEmail, 'បានរក្សាទុកការកំណត់កម្មវិធី និង KHQR', 'settings');
    }
  } catch (err) {
    handleFirestoreError(err, OperationType.WRITE, 'settings/app');
  }
}
