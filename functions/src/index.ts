import * as admin from 'firebase-admin';
import { onCall, HttpsError } from 'firebase-functions/v2/https';

if (!admin.apps.length) {
  admin.initializeApp();
}

const db = admin.firestore();
const DAY_MS = 24 * 60 * 60 * 1000;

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
