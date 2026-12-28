import * as admin from 'firebase-admin';
import * as crypto from 'crypto';
import * as nodemailer from 'nodemailer';
import { onCall, HttpsError } from 'firebase-functions/v2/https';

if (!admin.apps.length) {
  admin.initializeApp();
}

const db = admin.firestore();
const DAY_MS = 24 * 60 * 60 * 1000;
const DEVICE_CHANGE_COOLDOWN_MS = 30 * DAY_MS;

function hashOtp(salt: string, uid: string, keyCode: string, otp: string): string {
  return crypto
    .createHash('sha256')
    .update(`${salt}:${uid}:${keyCode}:${otp}`)
    .digest('hex');
}

function safeEqualHex(a: string, b: string): boolean {
  if (!a || a.length !== b.length) return false;
  try {
    return crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));
  } catch {
    return false;
  }
}

async function sendFnOtpEmail(toEmail: string, otpCode: string, keyCode: string, deviceLabel: string) {
  const fromEmail = process.env.OTP_FROM_EMAIL || 'Khmer Drama Vault <no-reply@khmerdramavault.app>';
  const subject = 'Khmer Drama Vault — Device Change OTP Code';
  const html = `<p>Your code to move License Key <strong>${keyCode}</strong> to <strong>${deviceLabel}</strong> is:</p><h2 style="letter-spacing:6px;">${otpCode}</h2><p>Expires in 5 minutes. 1 device change allowed per 30 days.</p>`;

  if (process.env.RESEND_API_KEY) {
    const resp = await fetch('https://api.resend.com/emails', {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${process.env.RESEND_API_KEY}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({ from: fromEmail, to: [toEmail], subject, html }),
    });
    if (!resp.ok) {
      throw new HttpsError('unavailable', `Email delivery failed (${resp.status}).`);
    }
    return 'resend';
  }

  if (process.env.SMTP_HOST && process.env.SMTP_USER && process.env.SMTP_PASS) {
    const port = Number(process.env.SMTP_PORT || 587);
    const transporter = nodemailer.createTransport({
      host: process.env.SMTP_HOST,
      port,
      secure: process.env.SMTP_SECURE === 'true' || port === 465,
      auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
    });
    await transporter.sendMail({ from: fromEmail, to: toEmail, subject, html });
    return 'smtp';
  }

  throw new HttpsError('failed-precondition', 'Email OTP provider not configured on Cloud Functions.');
}

async function assertAdmin(uid: string | undefined): Promise<string> {
  if (!uid) throw new HttpsError('unauthenticated', 'Authentication required.');
  const snap = await db.collection('users').doc(uid).get();
  if (!snap.exists || snap.data()?.role !== 'ADMIN') {
    throw new HttpsError('permission-denied', 'Admin privileges required.');
  }
  return String(snap.data()?.email || uid);
}

/**
 * Atomic server-side membership purchase from user wallet balance.
 * Enforces App Check, idempotency (requestId), authoritative plan price/duration,
 * non-negative balance, and automatic renewal/extension using trusted server time.
 */
export const purchaseMembership = onCall({ enforceAppCheck: true }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in required.');

  const planId = String(request.data?.planId || '').trim();
  const requestId = String(request.data?.requestId || '').trim();
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(planId) || !/^[a-zA-Z0-9_-]{8,128}$/.test(requestId)) {
    throw new HttpsError('invalid-argument', 'Invalid planId or requestId.');
  }

  const nowMs = Date.now();
  const reqRef = db.collection('purchaseRequests').doc(requestId);
  const userRef = db.collection('users').doc(uid);
  const planRef = db.collection('plans').doc(planId);

  return db.runTransaction(async (tx) => {
    const [reqSnap, userSnap, planSnap] = await Promise.all([
      tx.get(reqRef),
      tx.get(userRef),
      tx.get(planRef),
    ]);

    if (reqSnap.exists) {
      throw new HttpsError('already-exists', 'Duplicate purchase request blocked.');
    }
    if (!userSnap.exists) {
      throw new HttpsError('not-found', 'User profile not found.');
    }
    if (!planSnap.exists || planSnap.data()?.active !== true) {
      throw new HttpsError('failed-precondition', 'Membership plan is unavailable.');
    }

    const user = userSnap.data()!;
    const plan = planSnap.data()!;
    if (user.banned) {
      throw new HttpsError('permission-denied', 'Account is suspended.');
    }

    const priceUsd = Number(plan.priceUsd);
    const durationDays = Math.max(1, Math.round(Number(plan.durationDays)));
    const currentBalance = Number(user.walletBalance || 0);
    if (!Number.isFinite(priceUsd) || priceUsd <= 0 || currentBalance < priceUsd) {
      throw new HttpsError('failed-precondition', 'Insufficient wallet balance.');
    }

    const nextBalance = Number((currentBalance - priceUsd).toFixed(2));
    const existingExpiresAt = Number(user.expiresAt || 0);
    const baseMs = Math.max(nowMs, existingExpiresAt);
    const startAt = existingExpiresAt > nowMs && user.membershipStartAt ? Number(user.membershipStartAt) : nowMs;
    const nextExpiresAt = baseMs + durationDays * DAY_MS;

    tx.set(reqRef, {
      requestId,
      uid,
      planId,
      planName: String(plan.name || ''),
      amountUsd: priceUsd,
      durationDays,
      previousExpiresAt: existingExpiresAt,
      newExpiresAt: nextExpiresAt,
      createdAt: nowMs,
    });

    tx.update(userRef, {
      walletBalance: nextBalance,
      expiresAt: nextExpiresAt,
      membershipPlanId: planId,
      membershipPlanName: String(plan.name || ''),
      membershipStartAt: startAt,
      membershipStatus: 'ACTIVE',
      lastSeenAt: nowMs,
    });

    const txRef = db.collection('transactions').doc(`tx-${nowMs}-${requestId.slice(-8)}`);
    tx.set(txRef, {
      id: txRef.id,
      uid,
      userEmail: String(user.email || ''),
      kind: 'PLAN_BUY',
      amountUsd: -priceUsd,
      note: `Membership: ${plan.name} (+${durationDays}d)`,
      createdAt: nowMs,
    });

    return { nextBalance, nextExpiresAt, startAt, planName: String(plan.name || '') };
  });
});

/**
 * Atomic one-device session binding & validation.
 */
export const bindOrValidateDevice = onCall({ enforceAppCheck: true }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in required.');

  const deviceTokenHash = String(request.data?.deviceTokenHash || '').trim();
  const deviceLabel = String(request.data?.deviceLabel || 'Browser · Device').slice(0, 80);
  if (deviceTokenHash.length < 32 || deviceTokenHash.length > 128) {
    throw new HttpsError('invalid-argument', 'Invalid deviceTokenHash.');
  }

  const nowMs = Date.now();
  const sessionRef = db.collection('deviceSessions').doc(uid);
  const userRef = db.collection('users').doc(uid);

  return db.runTransaction(async (tx) => {
    const [sessSnap, userSnap] = await Promise.all([tx.get(sessionRef), tx.get(userRef)]);
    if (userSnap.exists && userSnap.data()?.role === 'ADMIN') {
      return { status: 'BYPASS_ADMIN' };
    }
    if (!sessSnap.exists) {
      tx.set(sessionRef, {
        uid,
        deviceTokenHash,
        deviceLabel,
        boundAt: nowMs,
        lastSeenAt: nowMs,
        sessionVersion: 1,
      });
      if (userSnap.exists) {
        tx.update(userRef, {
          boundDeviceHash: deviceTokenHash,
          boundDeviceLabel: deviceLabel,
          boundAt: nowMs,
          sessionVersion: 1,
        });
      }
      return { status: 'BOUND_THIS_DEVICE', deviceLabel, boundAt: nowMs };
    }

    const existing = sessSnap.data()!;
    if (existing.deviceTokenHash !== deviceTokenHash) {
      throw new HttpsError(
        'failed-precondition',
        `Account already bound to another device (${existing.deviceLabel}).`
      );
    }

    tx.update(sessionRef, { lastSeenAt: nowMs, deviceLabel });
    return { status: 'BOUND_THIS_DEVICE', deviceLabel: existing.deviceLabel, boundAt: existing.boundAt };
  });
});

/**
 * Admin-only reset of a user's bound device.
 */
export const resetDeviceBinding = onCall({ enforceAppCheck: true }, async (request) => {
  const adminEmail = await assertAdmin(request.auth?.uid);
  const targetUid = String(request.data?.targetUid || '').trim();
  if (!/^[a-zA-Z0-9_-]{1,128}$/.test(targetUid)) {
    throw new HttpsError('invalid-argument', 'Invalid targetUid.');
  }

  const nowMs = Date.now();
  const sessionRef = db.collection('deviceSessions').doc(targetUid);
  const userRef = db.collection('users').doc(targetUid);

  await db.runTransaction(async (tx) => {
    const userSnap = await tx.get(userRef);
    tx.delete(sessionRef);
    if (userSnap.exists) {
      const nextVer = Number(userSnap.data()?.sessionVersion || 0) + 1;
      tx.update(userRef, {
        boundDeviceHash: '',
        boundDeviceLabel: '',
        boundAt: 0,
        sessionVersion: nextVer,
      });
    }
    const logRef = db.collection('activityLogs').doc(`log-${nowMs}-dev`);
    tx.set(logRef, {
      id: logRef.id,
      actorEmail: adminEmail,
      action: `Reset device binding for ${targetUid}`,
      category: 'device',
      createdAt: nowMs,
    });
  });

  return { ok: true };
});

/**
 * Atomic License Key Activation — ONE KEY = ONE ACCOUNT = ONE ACTIVE DEVICE.
 * Uses Firestore runTransaction to eliminate simultaneous activation race conditions.
 */
export const activateLicenseKey = onCall({ enforceAppCheck: true }, async (request) => {
  const uid = request.auth?.uid;
  const email = String(request.auth?.token?.email || '');
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in required.');

  const keyCode = String(request.data?.keyCode || '').trim().toUpperCase();
  const deviceTokenHash = String(request.data?.deviceTokenHash || '').trim();
  const deviceLabel = String(request.data?.deviceLabel || 'Browser · Device').slice(0, 80);

  if (keyCode.length < 4 || keyCode.length > 64) {
    throw new HttpsError('invalid-argument', 'Invalid license key.');
  }
  if (deviceTokenHash.length < 32 || deviceTokenHash.length > 128) {
    throw new HttpsError('invalid-argument', 'Invalid device session hash.');
  }

  const nowMs = Date.now();
  const keyRef = db.collection('keys').doc(keyCode);
  const userRef = db.collection('users').doc(uid);
  const sessionRef = db.collection('deviceSessions').doc(uid);

  return db.runTransaction(async (tx) => {
    const [keySnap, userSnap, sessionSnap] = await Promise.all([
      tx.get(keyRef),
      tx.get(userRef),
      tx.get(sessionRef),
    ]);

    if (!keySnap.exists) throw new HttpsError('not-found', 'License key not found.');
    if (!userSnap.exists) throw new HttpsError('not-found', 'User profile not found.');

    const key = keySnap.data()!;
    const user = userSnap.data()!;
    if (user.banned) throw new HttpsError('permission-denied', 'Account is suspended.');
    if (key.status === 'REVOKED') throw new HttpsError('failed-precondition', 'Key is revoked.');
    if (key.status === 'SUSPENDED') throw new HttpsError('failed-precondition', 'Key is suspended.');
    if (key.status !== 'UNUSED') throw new HttpsError('already-exists', 'Key already activated.');

    // Enforce account device consistency if already bound to a different device
    if (sessionSnap.exists && sessionSnap.data()?.deviceTokenHash !== deviceTokenHash) {
      throw new HttpsError('failed-precondition', 'Account already bound to another device.');
    }

    const durationDays = Math.max(1, Math.round(Number(key.durationDays || 1)));
    const baseMs = Math.max(nowMs, Number(user.expiresAt || 0));
    const nextExpiresAt = baseMs + durationDays * DAY_MS;
    const startAt = Number(user.expiresAt || 0) > nowMs && user.membershipStartAt ? Number(user.membershipStartAt) : nowMs;
    const nextVer = Math.max(1, Number(key.sessionVersion || 0) + 1);

    tx.update(keyRef, {
      status: 'ACTIVE',
      redeemedByUid: uid,
      redeemedByEmail: email || String(user.email || ''),
      redeemedAt: nowMs,
      expiresAt: nextExpiresAt,
      boundDeviceHash: deviceTokenHash,
      boundDeviceLabel: deviceLabel,
      boundAt: nowMs,
      lastActivityAt: nowMs,
      sessionVersion: nextVer,
    });

    tx.set(sessionRef, {
      uid,
      deviceTokenHash,
      deviceLabel,
      boundAt: sessionSnap.exists ? Number(sessionSnap.data()?.boundAt || nowMs) : nowMs,
      lastSeenAt: nowMs,
      sessionVersion: nextVer,
    });

    tx.update(userRef, {
      expiresAt: nextExpiresAt,
      membershipPlanId: String(key.planId || user.membershipPlanId || ''),
      membershipPlanName: String(key.planName || `${durationDays} Days`),
      membershipStartAt: startAt,
      membershipStatus: 'ACTIVE',
      boundDeviceHash: deviceTokenHash,
      boundDeviceLabel: deviceLabel,
      boundAt: nowMs,
      sessionVersion: nextVer,
      lastSeenAt: nowMs,
    });

    const txRef = db.collection('transactions').doc(`tx-${nowMs}-key`);
    tx.set(txRef, {
      id: txRef.id,
      uid,
      userEmail: email || String(user.email || ''),
      kind: 'KEY_REDEEM',
      amountUsd: 0,
      note: `Redeemed ${keyCode} (+${durationDays}d)`,
      createdAt: nowMs,
    });

    const logRef = db.collection('activityLogs').doc(`log-${nowMs}-act`);
    tx.set(logRef, {
      id: logRef.id,
      actorEmail: email || uid,
      action: `Activated key ${keyCode} bound to ${deviceLabel}`,
      category: 'key',
      createdAt: nowMs,
    });

    return { keyCode, durationDays, expiresAt: nextExpiresAt, boundDeviceLabel: deviceLabel };
  });
});

/**
 * Validates key ownership, active status, expiration, and bound device.
 * Legacy ACTIVE keys without a device hash are lazily auto-bound on first validated use.
 */
export const validateKeyAndDevice = onCall({ enforceAppCheck: true }, async (request) => {
  const uid = request.auth?.uid;
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in required.');

  const keyCode = String(request.data?.keyCode || '').trim().toUpperCase();
  const deviceTokenHash = String(request.data?.deviceTokenHash || '').trim();
  const deviceLabel = String(request.data?.deviceLabel || 'Browser · Device').slice(0, 80);

  if (keyCode.length < 4 || deviceTokenHash.length < 32) {
    throw new HttpsError('invalid-argument', 'Invalid keyCode or deviceTokenHash.');
  }

  const nowMs = Date.now();
  const keyRef = db.collection('keys').doc(keyCode);

  return db.runTransaction(async (tx) => {
    const snap = await tx.get(keyRef);
    if (!snap.exists) throw new HttpsError('not-found', 'Key not found.');
    const key = snap.data()!;

    if (key.redeemedByUid !== uid) {
      throw new HttpsError('permission-denied', 'Key belongs to another account.');
    }
    if (key.status === 'SUSPENDED') return { state: 'KEY_SUSPENDED', keyCode };
    if (key.status === 'REVOKED') return { state: 'KEY_REVOKED', keyCode };
    if (Number(key.expiresAt || 0) > 0 && Number(key.expiresAt) <= nowMs) {
      return { state: 'KEY_EXPIRED', keyCode, expiresAt: Number(key.expiresAt) };
    }

    const lastChange = Number(key.lastDeviceChangeAt || 0);
    const nextDeviceChangeAt = lastChange > 0 ? lastChange + DEVICE_CHANGE_COOLDOWN_MS : 0;

    // Auto-bind legacy active key with no boundDeviceHash yet
    if (!key.boundDeviceHash) {
      tx.update(keyRef, {
        boundDeviceHash: deviceTokenHash,
        boundDeviceLabel: deviceLabel,
        boundAt: nowMs,
        lastActivityAt: nowMs,
        sessionVersion: Math.max(1, Number(key.sessionVersion || 0) + 1),
        migratedAutoBound: true,
      });
      return {
        state: 'VALID_AUTO_BOUND',
        keyCode,
        boundDeviceLabel: deviceLabel,
        boundAt: nowMs,
        nextDeviceChangeAt,
      };
    }

    if (key.boundDeviceHash !== deviceTokenHash) {
      return {
        state: 'DEVICE_MISMATCH',
        keyCode,
        boundDeviceLabel: String(key.boundDeviceLabel || 'Another Device'),
        boundAt: Number(key.boundAt || 0),
        nextDeviceChangeAt,
      };
    }

    tx.update(keyRef, { lastActivityAt: nowMs, boundDeviceLabel: deviceLabel });
    return {
      state: 'VALID',
      keyCode,
      boundDeviceLabel: deviceLabel,
      boundAt: Number(key.boundAt || 0),
      nextDeviceChangeAt,
    };
  });
});

/**
 * Generates a hashed 6-digit Email OTP challenge for rolling 30-day device change.
 */
export const requestDeviceChangeOtp = onCall({ enforceAppCheck: true }, async (request) => {
  const uid = request.auth?.uid;
  const email = String(request.auth?.token?.email || '').trim().toLowerCase();
  if (!uid || !email) throw new HttpsError('unauthenticated', 'Verified email authentication required.');

  const keyCode = String(request.data?.keyCode || '').trim().toUpperCase();
  const targetDeviceHash = String(request.data?.deviceTokenHash || '').trim();
  const targetDeviceLabel = String(request.data?.deviceLabel || 'Browser · Device').slice(0, 80);

  if (keyCode.length < 4 || targetDeviceHash.length < 32) {
    throw new HttpsError('invalid-argument', 'Invalid OTP request parameters.');
  }

  const nowMs = Date.now();
  const keySnap = await db.collection('keys').doc(keyCode).get();
  if (!keySnap.exists) throw new HttpsError('not-found', 'License key not found.');
  const key = keySnap.data()!;
  if (key.redeemedByUid !== uid) throw new HttpsError('permission-denied', 'Key does not belong to you.');
  if (key.status !== 'ACTIVE') throw new HttpsError('failed-precondition', 'Only ACTIVE keys can change devices.');

  const lastChange = Number(key.lastDeviceChangeAt || 0);
  if (lastChange > 0 && nowMs - lastChange < DEVICE_CHANGE_COOLDOWN_MS) {
    const nextEligibleAt = lastChange + DEVICE_CHANGE_COOLDOWN_MS;
    throw new HttpsError('resource-exhausted', `Device change allowed once per 30 days. Next eligible: ${new Date(nextEligibleAt).toISOString()}`);
  }

  // Persistent Firestore resend cooldown (60s) & hourly limit (5/hr)
  const recentSnap = await db
    .collection('keyDeviceOtps')
    .where('uid', '==', uid)
    .where('createdAt', '>=', nowMs - 60 * 60_000)
    .limit(6)
    .get();
  if (recentSnap.size >= 5) {
    throw new HttpsError('resource-exhausted', 'Too many OTP requests this hour.');
  }
  const hasRecent = recentSnap.docs.some((d) => Number(d.data()?.createdAt || 0) >= nowMs - 60_000);
  if (hasRecent) {
    throw new HttpsError('resource-exhausted', 'Please wait 60 seconds before requesting another OTP.');
  }

  const otpCode = String(crypto.randomInt(100000, 1000000));
  const salt = crypto.randomBytes(16).toString('hex');
  const challengeId = `otp_${nowMs}_${crypto.randomBytes(8).toString('hex')}`;
  const expiresAt = nowMs + 5 * 60_000;

  const provider = await sendFnOtpEmail(email, otpCode, keyCode, targetDeviceLabel);

  await db.collection('keyDeviceOtps').doc(challengeId).set({
    id: challengeId,
    uid,
    keyCode,
    targetDeviceHash,
    targetDeviceLabel,
    otpSalt: salt,
    otpHash: hashOtp(salt, uid, keyCode, otpCode),
    attempts: 0,
    maxAttempts: 5,
    expiresAt,
    consumed: false,
    createdAt: nowMs,
  });

  return { challengeId, expiresAt, provider, nextResendAt: nowMs + 60_000 };
});

/**
 * Verifies Email OTP atomically, enforces rolling 30-day cooldown, and rotates key + user device binding.
 */
export const verifyDeviceChangeOtp = onCall({ enforceAppCheck: true }, async (request) => {
  const uid = request.auth?.uid;
  const email = String(request.auth?.token?.email || uid || '');
  if (!uid) throw new HttpsError('unauthenticated', 'Sign in required.');

  const challengeId = String(request.data?.challengeId || '').trim();
  const keyCode = String(request.data?.keyCode || '').trim().toUpperCase();
  const otp = String(request.data?.otp || '').trim();
  const deviceTokenHash = String(request.data?.deviceTokenHash || '').trim();

  if (!challengeId || !keyCode || !/^\d{6}$/.test(otp) || deviceTokenHash.length < 32) {
    throw new HttpsError('invalid-argument', 'Invalid OTP verification payload.');
  }

  const nowMs = Date.now();
  const chRef = db.collection('keyDeviceOtps').doc(challengeId);
  const keyRef = db.collection('keys').doc(keyCode);
  const sessionRef = db.collection('deviceSessions').doc(uid);
  const userRef = db.collection('users').doc(uid);

  return db.runTransaction(async (tx) => {
    const [chSnap, keySnap] = await Promise.all([tx.get(chRef), tx.get(keyRef)]);
    if (!chSnap.exists) throw new HttpsError('not-found', 'OTP challenge not found.');
    if (!keySnap.exists) throw new HttpsError('not-found', 'License key not found.');

    const ch = chSnap.data()!;
    const key = keySnap.data()!;

    if (ch.uid !== uid || ch.keyCode !== keyCode || key.redeemedByUid !== uid) {
      throw new HttpsError('permission-denied', 'Ownership mismatch.');
    }
    if (ch.consumed) throw new HttpsError('already-exists', 'OTP already used.');
    if (nowMs > Number(ch.expiresAt)) throw new HttpsError('deadline-exceeded', 'OTP expired.');
    if (Number(ch.attempts) >= Number(ch.maxAttempts || 5)) {
      throw new HttpsError('resource-exhausted', 'Maximum OTP attempts exceeded.');
    }
    if (ch.targetDeviceHash !== deviceTokenHash) {
      throw new HttpsError('permission-denied', 'OTP must be verified from the target device.');
    }

    const lastChange = Number(key.lastDeviceChangeAt || 0);
    if (lastChange > 0 && nowMs - lastChange < DEVICE_CHANGE_COOLDOWN_MS) {
      throw new HttpsError('resource-exhausted', '30-day device change cooldown active.');
    }

    const expectedHash = String(ch.otpHash || '');
    const saltMatch = String(ch.otpSalt || '');
    if (!saltMatch || !expectedHash) {
      throw new HttpsError('failed-precondition', 'Invalid OTP challenge state.');
    }
    const candidateHash = hashOtp(saltMatch, uid, keyCode, otp);
    if (!safeEqualHex(candidateHash, expectedHash)) {
      tx.update(chRef, { attempts: Number(ch.attempts || 0) + 1 });
      throw new HttpsError('invalid-argument', 'Incorrect OTP code.');
    }

    const nextVer = Math.max(1, Number(key.sessionVersion || 0) + 1);
    const nextChangeCount = Number(key.deviceChangeCount || 0) + 1;
    const label = String(ch.targetDeviceLabel || 'Browser · Device').slice(0, 80);

    tx.update(chRef, { consumed: true });
    tx.update(keyRef, {
      boundDeviceHash: deviceTokenHash,
      boundDeviceLabel: label,
      boundAt: nowMs,
      lastActivityAt: nowMs,
      lastDeviceChangeAt: nowMs,
      deviceChangeCount: nextChangeCount,
      sessionVersion: nextVer,
    });
    tx.set(sessionRef, {
      uid,
      deviceTokenHash,
      deviceLabel: label,
      boundAt: nowMs,
      lastSeenAt: nowMs,
      sessionVersion: nextVer,
    });
    tx.update(userRef, {
      boundDeviceHash: deviceTokenHash,
      boundDeviceLabel: label,
      boundAt: nowMs,
      sessionVersion: nextVer,
      lastSeenAt: nowMs,
    });

    const logRef = db.collection('activityLogs').doc(`log-${nowMs}-chg`);
    tx.set(logRef, {
      id: logRef.id,
      actorEmail: email,
      action: `OTP device change for ${keyCode} -> ${label}`,
      category: 'device',
      createdAt: nowMs,
    });

    return { ok: true, boundDeviceLabel: label, nextDeviceChangeAt: nowMs + DEVICE_CHANGE_COOLDOWN_MS };
  });
});

/**
 * Admin-only License Key status control (ACTIVE, SUSPENDED, REVOKED) with audit log.
 */
export const adminManageLicenseKey = onCall({ enforceAppCheck: true }, async (request) => {
  const adminEmail = await assertAdmin(request.auth?.uid);
  const keyCode = String(request.data?.keyCode || '').trim().toUpperCase();
  const status = String(request.data?.status || '').trim().toUpperCase();
  const reason = String(request.data?.reason || '').trim().slice(0, 200);

  if (!keyCode || !['ACTIVE', 'SUSPENDED', 'REVOKED'].includes(status)) {
    throw new HttpsError('invalid-argument', 'Invalid keyCode or status.');
  }

  const nowMs = Date.now();
  const keyRef = db.collection('keys').doc(keyCode);

  await db.runTransaction(async (tx) => {
    const snap = await tx.get(keyRef);
    if (!snap.exists) throw new HttpsError('not-found', 'License key not found.');
    const patch: Record<string, unknown> = { status };
    if (status === 'SUSPENDED') {
      patch.suspendedAt = nowMs;
      patch.suspendedReason = reason || 'Suspended by Admin';
    } else if (status === 'ACTIVE') {
      patch.suspendedAt = 0;
      patch.suspendedReason = '';
    }
    tx.update(keyRef, patch);

    const logRef = db.collection('activityLogs').doc(`log-${nowMs}-kstatus`);
    tx.set(logRef, {
      id: logRef.id,
      actorEmail: adminEmail,
      action: `Admin set key ${keyCode} -> ${status}${reason ? ` (${reason})` : ''}`,
      category: 'key',
      createdAt: nowMs,
    });
  });

  return { ok: true, keyCode, status };
});

/**
 * Admin-only reset of per-key device binding (with optional cooldown reset) + audit log.
 */
export const adminResetKeyDevice = onCall({ enforceAppCheck: true }, async (request) => {
  const adminEmail = await assertAdmin(request.auth?.uid);
  const keyCode = String(request.data?.keyCode || '').trim().toUpperCase();
  const clearCooldown = Boolean(request.data?.clearCooldown);
  if (!keyCode) throw new HttpsError('invalid-argument', 'Invalid keyCode.');

  const nowMs = Date.now();
  const keyRef = db.collection('keys').doc(keyCode);

  await db.runTransaction(async (tx) => {
    const keySnap = await tx.get(keyRef);
    if (!keySnap.exists) throw new HttpsError('not-found', 'License key not found.');
    const key = keySnap.data()!;
    const nextVer = Math.max(1, Number(key.sessionVersion || 0) + 1);
    const patch: Record<string, unknown> = {
      boundDeviceHash: '',
      boundDeviceLabel: '',
      boundAt: 0,
      sessionVersion: nextVer,
    };
    if (clearCooldown) patch.lastDeviceChangeAt = 0;
    tx.update(keyRef, patch);

    if (key.redeemedByUid) {
      const uid = String(key.redeemedByUid);
      tx.delete(db.collection('deviceSessions').doc(uid));
      const userRef = db.collection('users').doc(uid);
      const userSnap = await tx.get(userRef);
      if (userSnap.exists) {
        tx.update(userRef, {
          boundDeviceHash: '',
          boundDeviceLabel: '',
          boundAt: 0,
          sessionVersion: nextVer,
        });
      }
    }

    const logRef = db.collection('activityLogs').doc(`log-${nowMs}-kreset`);
    tx.set(logRef, {
      id: logRef.id,
      actorEmail: adminEmail,
      action: `Admin reset device binding for key ${keyCode}${clearCooldown ? ' (cooldown cleared)' : ''}`,
      category: 'device',
      createdAt: nowMs,
    });
  });

  return { ok: true };
});
