import React, { useEffect, useState } from 'react';
import {
  AlertTriangle,
  CheckCircle2,
  Clock,
  KeyRound,
  Loader2,
  Mail,
  ShieldCheck,
  Smartphone,
  X,
} from 'lucide-react';
import type { LicenseKey } from '../types/vault';
import {
  DEVICE_CHANGE_COOLDOWN_MS,
  requestDeviceChangeOtpAction,
  verifyAndChangeKeyDeviceWithOtp,
} from '../lib/vaultService';

interface DeviceChangeOtpModalProps {
  open: boolean;
  onClose: () => void;
  userUid: string;
  userEmail: string;
  activeKey: LicenseKey | null;
  currentDeviceLabel: string;
  serverNowMs: number;
  onSuccess: (message: string) => void;
}

function maskEmail(email: string): string {
  const parts = email.split('@');
  if (parts.length !== 2) return email;
  const [name, domain] = parts;
  if (name.length <= 2) return `${name[0] || '*'}***@${domain}`;
  return `${name.slice(0, 2)}***${name.slice(-1)}@${domain}`;
}

export const DeviceChangeOtpModal: React.FC<DeviceChangeOtpModalProps> = ({
  open,
  onClose,
  userUid,
  userEmail,
  activeKey,
  currentDeviceLabel,
  serverNowMs,
  onSuccess,
}) => {
  const [step, setStep] = useState<'request' | 'verify'>('request');
  const [challengeId, setChallengeId] = useState('');
  const [providerLabel, setProviderLabel] = useState('');
  const [otp, setOtp] = useState('');
  const [resendAt, setResendAt] = useState(0);
  const [nowMs, setNowMs] = useState(() => serverNowMs || Date.now());
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setError(null);
    setInfo(null);
    setOtp('');
    setStep('request');
    setChallengeId('');
    setNowMs(serverNowMs || Date.now());
  }, [open, serverNowMs]);

  useEffect(() => {
    if (!open || resendAt <= nowMs) return;
    const t = window.setInterval(() => setNowMs((prev) => prev + 1000), 1000);
    return () => window.clearInterval(t);
  }, [open, resendAt, nowMs]);

  if (!open || !activeKey) return null;

  const lastChange = Number(activeKey.lastDeviceChangeAt || 0);
  const nextEligibleAt = lastChange > 0 ? lastChange + DEVICE_CHANGE_COOLDOWN_MS : 0;
  const isCoolingDown = nextEligibleAt > nowMs;
  const cooldownDaysLeft = isCoolingDown
    ? Math.max(1, Math.ceil((nextEligibleAt - nowMs) / (24 * 60 * 60 * 1000)))
    : 0;
  const resendSecondsLeft = resendAt > nowMs ? Math.ceil((resendAt - nowMs) / 1000) : 0;

  const handleRequestOtp = async () => {
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      const res = await requestDeviceChangeOtpAction({
        uid: userUid,
        email: userEmail,
        keyCode: activeKey.keyCode,
        lastDeviceChangeAt: lastChange || undefined,
      });
      setChallengeId(res.challengeId);
      setProviderLabel(res.provider === 'resend' ? 'Resend Email' : 'SMTP Email');
      setResendAt(res.nextResendAt || Date.now() + 60_000);
      setStep('verify');
      setInfo(`លេខកូដ OTP 6 ខ្ទង់ត្រូវបានផ្ញើទៅ ${maskEmail(userEmail)} រួចហើយ។`);
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'មិនអាចផ្ញើលេខកូដ OTP បានទេ។';
      setError(msg);
    } finally {
      setBusy(false);
    }
  };

  const handleVerifyOtp = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!/^\d{6}$/.test(otp.trim())) {
      setError('សូមបញ្ចូលលេខកូដ OTP ចំនួន 6 ខ្ទង់។');
      return;
    }
    setBusy(true);
    setError(null);
    setInfo(null);
    try {
      const res = await verifyAndChangeKeyDeviceWithOtp({
        challengeId,
        uid: userUid,
        keyCode: activeKey.keyCode,
        otp: otp.trim(),
      });
      onSuccess(`បានប្តូរឧបករណ៍ទៅ ${res.boundDeviceLabel} ដោយជោគជ័យ!`);
      onClose();
    } catch (err) {
      setError(err instanceof Error ? err.message : 'ផ្ទៀងផ្ទាត់ OTP បរាជ័យ។');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/80 px-4 backdrop-blur-sm"
      role="dialog"
      aria-modal="true"
      aria-labelledby="otp-modal-title"
    >
      <div className="w-full max-w-md rounded-2xl border border-[#242936] bg-[#111318] p-5 shadow-2xl">
        <div className="flex items-start justify-between gap-3">
          <div className="flex items-center gap-2.5">
            <div className="flex h-10 w-10 items-center justify-center rounded-xl border border-[#D4A24C]/35 bg-[#D4A24C]/10 text-[#D4A24C]">
              <KeyRound className="h-5 w-5" />
            </div>
            <div>
              <h3 id="otp-modal-title" className="text-base font-bold text-[#F5F7FA]">
                ប្តូរឧបករណ៍ (Email OTP)
              </h3>
              <p className="text-[11px] text-[#9BA3B4]">
                គោលការណ៍៖ 1 ដងក្នុង 30 ថ្ងៃ (Rolling 30 Days)
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded-lg p-1.5 text-[#9BA3B4] hover:bg-[#171A21] hover:text-[#F5F7FA]"
            aria-label="Close"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-4 space-y-2 rounded-xl border border-[#242936] bg-[#171A21] p-3 text-xs">
          <div className="flex items-center justify-between gap-2">
            <span className="text-[#9BA3B4]">License Key</span>
            <span className="font-mono font-semibold text-[#D4A24C]">{activeKey.keyCode}</span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[#9BA3B4]">ឧបករណ៍កំពុងភ្ជាប់</span>
            <span className="flex items-center gap-1 font-medium text-[#F5F7FA]">
              <Smartphone className="h-3.5 w-3.5 text-[#9BA3B4]" />
              {activeKey.boundDeviceLabel || 'មិនទាន់ភ្ជាប់'}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2">
            <span className="text-[#9BA3B4]">ឧបករណ៍ថ្មី</span>
            <span className="font-medium text-emerald-300">
              {currentDeviceLabel || 'Browser · Device'}
            </span>
          </div>
          <div className="flex items-center justify-between gap-2 border-t border-[#242936] pt-2">
            <span className="text-[#9BA3B4]">អ៊ីមែលផ្ទៀងផ្ទាត់</span>
            <span className="flex items-center gap-1 font-mono text-[11px] text-[#F5F7FA]">
              <Mail className="h-3 w-3 text-[#D4A24C]" />
              {maskEmail(userEmail)}
            </span>
          </div>
        </div>

        {isCoolingDown ? (
          <div className="mt-4 rounded-xl border border-amber-500/35 bg-amber-500/10 p-3.5 text-xs text-amber-200">
            <div className="flex items-center gap-2 font-semibold">
              <Clock className="h-4 w-4 text-amber-300" />
              កំពុងស្ថិតក្នុងរយៈពេលរង់ចាំ 30 ថ្ងៃ
            </div>
            <p className="mt-1.5 leading-relaxed text-amber-100/85">
              អ្នកអាចប្តូរឧបករណ៍ម្តងទៀតបាននៅថ្ងៃ{' '}
              <span className="font-mono font-bold text-[#F5F7FA]">
                {new Date(nextEligibleAt).toLocaleDateString('km-KH')}
              </span>{' '}
              (នៅសល់ {cooldownDaysLeft} ថ្ងៃ)។ ប្រសិនបើមានបញ្ហាបន្ទាន់ សូមទាក់ទង Admin។
            </p>
          </div>
        ) : step === 'request' ? (
          <div className="mt-4 space-y-3">
            <p className="text-xs leading-relaxed text-[#9BA3B4]">
              ប្រព័ន្ធនឹងផ្ញើលេខកូដ OTP 6 ខ្ទង់ (ផុតកំណត់ក្នុង 5 នាទី) ទៅអ៊ីមែលគណនីរបស់អ្នក
              ដើម្បីបញ្ជាក់ការផ្ទេរ Key ទៅឧបករណ៍ថ្មីនេះ។
            </p>
            <button
              type="button"
              onClick={handleRequestOtp}
              disabled={busy}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#D4A24C] px-4 py-2.5 text-xs font-bold text-[#090A0D] transition hover:bg-[#e1b563] disabled:opacity-50"
            >
              {busy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Mail className="h-4 w-4" />
              )}
              ផ្ញើលេខកូដ OTP ទៅអ៊ីមែល
            </button>
          </div>
        ) : (
          <form onSubmit={handleVerifyOtp} className="mt-4 space-y-3">
            <label className="block space-y-1.5">
              <div className="flex items-center justify-between text-[11px] text-[#9BA3B4]">
                <span>បញ្ចូលលេខកូដ OTP 6 ខ្ទង់</span>
                {providerLabel && (
                  <span className="font-mono text-[10px] text-emerald-300">
                    via {providerLabel}
                  </span>
                )}
              </div>
              <input
                type="text"
                inputMode="numeric"
                maxLength={6}
                autoComplete="one-time-code"
                value={otp}
                onChange={(e) => setOtp(e.target.value.replace(/\D/g, '').slice(0, 6))}
                placeholder="000000"
                className="w-full rounded-xl border border-[#242936] bg-[#090A0D] px-4 py-3 text-center font-mono text-xl font-bold tracking-[0.45em] text-[#F5F7FA] focus:border-[#D4A24C] focus:outline-none"
              />
            </label>

            <button
              type="submit"
              disabled={busy || otp.length !== 6}
              className="flex w-full items-center justify-center gap-2 rounded-xl bg-[#D4A24C] px-4 py-2.5 text-xs font-bold text-[#090A0D] transition hover:bg-[#e1b563] disabled:opacity-50"
            >
              {busy ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <ShieldCheck className="h-4 w-4" />
              )}
              ផ្ទៀងផ្ទាត់ &amp; ប្តូរទៅឧបករណ៍នេះ
            </button>

            <button
              type="button"
              onClick={handleRequestOtp}
              disabled={busy || resendSecondsLeft > 0}
              className="w-full rounded-xl border border-[#242936] bg-[#171A21] px-4 py-2 text-[11px] font-semibold text-[#9BA3B4] hover:border-[#D4A24C]/40 hover:text-[#F5F7FA] disabled:opacity-50"
            >
              {resendSecondsLeft > 0
                ? `ផ្ញើ OTP ម្តងទៀត (${resendSecondsLeft}s)`
                : 'ផ្ញើ OTP ម្តងទៀត'}
            </button>
          </form>
        )}

        {info && (
          <div className="mt-3 flex items-start gap-2 rounded-xl border border-emerald-500/35 bg-emerald-500/10 p-3 text-[11px] text-emerald-200">
            <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0 text-emerald-300" />
            <span>{info}</span>
          </div>
        )}

        {error && (
          <div className="mt-3 flex items-start gap-2 rounded-xl border border-rose-500/35 bg-rose-500/10 p-3 text-[11px] text-rose-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-rose-300" />
            <span>{error}</span>
          </div>
        )}
      </div>
    </div>
  );
};
