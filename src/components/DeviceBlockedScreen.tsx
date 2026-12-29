import { ShieldAlert, Smartphone, LogOut, RefreshCw, Mail, Clock } from 'lucide-react';
import { formatDateKm } from '../lib/driveUtils';
import { SupportCard } from './SupportCard';

interface DeviceBlockedScreenProps {
  userEmail: string;
  boundDeviceLabel: string;
  boundAt: number;
  activeKeyCode?: string;
  nextDeviceChangeAt?: number;
  serverNowMs?: number;
  rechecking?: boolean;
  onRecheck: () => void;
  onLogout: () => void;
  onOpenDeviceChangeOtp?: () => void;
}

export function DeviceBlockedScreen({
  userEmail,
  boundDeviceLabel,
  boundAt,
  activeKeyCode = '',
  nextDeviceChangeAt = 0,
  serverNowMs = Date.now(),
  rechecking = false,
  onRecheck,
  onLogout,
  onOpenDeviceChangeOtp,
}: DeviceBlockedScreenProps) {
  const isCooldownActive = nextDeviceChangeAt > serverNowMs;
  const cooldownDaysLeft = isCooldownActive
    ? Math.max(1, Math.ceil((nextDeviceChangeAt - serverNowMs) / (24 * 60 * 60 * 1000)))
    : 0;

  return (
    <div className="max-w-lg mx-auto my-10 bg-[#111318] border border-red-500/35 rounded-2xl p-8 text-center space-y-6 shadow-2xl">
      <div className="w-16 h-16 rounded-2xl bg-red-500/15 border border-red-500/30 flex items-center justify-center mx-auto">
        <ShieldAlert className="w-8 h-8 text-red-400" strokeWidth={1.6} />
      </div>

      <div className="space-y-2">
        <h2 className="text-2xl font-bold text-[#F4F1EA]">
          គណនីនេះត្រូវបានភ្ជាប់ជាមួយឧបករណ៍ផ្សេង
        </h2>
        <p className="text-sm text-[#9A9890] leading-relaxed">
          ដើម្បីសុវត្ថិភាព <span className="text-[#F4F1EA] font-semibold">1 Key = 1 Account = 1 Device</span> ប៉ុណ្ណោះក្នុងពេលតែមួយ។
        </p>
      </div>

      <div className="bg-[#090A0D] border border-white/10 rounded-xl p-4 text-left space-y-2.5 text-xs">
        <div className="flex items-center gap-2 text-[#D4A24C] font-semibold">
          <Smartphone className="w-4 h-4 shrink-0" />
          <span>ឧបករណ៍ដែលកំពុងភ្ជាប់ (Bound Device)</span>
        </div>
        <div className="space-y-1 text-[#9A9890]">
          <p>
            គណនី៖ <span className="text-[#F4F1EA] font-mono">{userEmail}</span>
          </p>
          {activeKeyCode && (
            <p>
              License Key៖ <span className="text-[#D4A24C] font-mono font-semibold">{activeKeyCode}</span>
            </p>
          )}
          <p>
            ឧបករណ៍៖ <span className="text-[#F4F1EA]">{boundDeviceLabel || 'ឧបករណ៍សកម្ម'}</span>
          </p>
          {boundAt > 0 && (
            <p>
              ភ្ជាប់នៅ៖ <span className="text-[#F4F1EA] tabular-nums">{formatDateKm(boundAt)}</span>
            </p>
          )}
          {nextDeviceChangeAt > 0 && (
            <p className="flex items-center gap-1.5 pt-1 text-amber-300">
              <Clock className="w-3.5 h-3.5 shrink-0" />
              <span>
                ថ្ងៃអាចប្តូរឧបករណ៍បន្ទាប់៖{' '}
                <span className="font-mono font-semibold">{formatDateKm(nextDeviceChangeAt)}</span>
                {isCooldownActive ? ` (នៅសល់ ${cooldownDaysLeft} ថ្ងៃ)` : ' (អាចប្តូរបាន)'}
              </span>
            </p>
          )}
        </div>
      </div>

      <p className="text-xs text-[#9A9890]">
        អ្នកអាចប្តូរឧបករណ៍បាន <span className="text-[#F4F1EA] font-semibold">1 ដងក្នុង 30 ថ្ងៃ</span> តាមរយៈ Email OTP ឬទាក់ទង Admin ដើម្បីចុច{' '}
        <span className="text-[#D4A24C] font-medium">Reset Device Binding</span> ជូនអ្នក។
      </p>

      <div className="flex flex-wrap items-center justify-center gap-3 pt-1">
        {activeKeyCode && onOpenDeviceChangeOtp && (
          <button
            type="button"
            onClick={onOpenDeviceChangeOtp}
            disabled={isCooldownActive}
            className="min-h-[44px] px-5 rounded-lg bg-[#D4A24C] hover:bg-[#E5B869] disabled:opacity-50 text-[#090A0D] text-sm font-semibold flex items-center gap-2 transition-colors"
          >
            <Mail className="w-4 h-4" />
            <span>
              {isCooldownActive
                ? `ប្តូរបាននៅសល់ ${cooldownDaysLeft} ថ្ងៃ`
                : 'ប្តូរឧបករណ៍ (Email OTP)'}
            </span>
          </button>
        )}
        <button
          type="button"
          onClick={onRecheck}
          disabled={rechecking}
          className="min-h-[44px] px-5 rounded-lg bg-[#171A21] hover:bg-white/10 border border-[#D4A24C]/40 disabled:opacity-60 text-[#F4F1EA] text-sm font-semibold flex items-center gap-2 transition-colors"
        >
          <RefreshCw className={`w-4 h-4 ${rechecking ? 'animate-spin' : ''}`} />
          <span>ពិនិត្យម្តងទៀត</span>
        </button>
        <button
          type="button"
          onClick={onLogout}
          className="min-h-[44px] px-5 rounded-lg bg-[#171A21] hover:bg-white/10 border border-white/10 text-[#F4F1EA] text-sm font-medium flex items-center gap-2 transition-colors"
        >
          <LogOut className="w-4 h-4" />
          <span>ចាកចេញ</span>
        </button>
      </div>

      <SupportCard variant="compact" />
    </div>
  );
}
