import { useEffect, useState } from 'react';
import {
  KeyRound,
  ClipboardPaste,
  Clock,
  Copy,
  Check,
  Upload,
  CheckCircle2,
  ShieldCheck,
  Smartphone,
  Wallet,
  ShoppingBag,
  Loader2,
  Mail,
} from 'lucide-react';
import type {
  AppSettings,
  DeviceBindingState,
  LicenseKey,
  MembershipStatus,
  PaymentSubmission,
  PricingPlan,
  UserProfile,
} from '../types/vault';
import {
  copyToClipboard,
  formatCountdownKm,
  formatDateKm,
  formatUsd,
  pasteFromClipboard,
  readAndCompressImageAsDataUrl,
} from '../lib/driveUtils';
import { KhqrPanel } from './KhqrPanel';
import { SupportCard } from './SupportCard';

interface RedeemAndTimerViewProps {
  mode: 'redeem' | 'timer';
  currentUser: UserProfile;
  settings: AppSettings;
  plans: PricingPlan[];
  payments: PaymentSubmission[];
  serverNowMs: number;
  deviceLabel?: string;
  deviceBindingState?: DeviceBindingState;
  activeKey?: LicenseKey | null;
  nextDeviceChangeAt?: number;
  onOpenDeviceChangeOtp?: () => void;
  purchasingPlanId?: string | null;
  onRedeemKey: (code: string) => Promise<void>;
  onSubmitPlanPayment: (payload: {
    plan: PricingPlan;
    txRef: string;
    receiptDataUrl: string;
  }) => Promise<void>;
  onBuyPlanWithWallet: (plan: PricingPlan) => Promise<void>;
  onGoToWallet?: () => void;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export function RedeemAndTimerView({
  mode,
  currentUser,
  settings,
  plans,
  payments,
  serverNowMs,
  deviceLabel = '',
  deviceBindingState = 'CHECKING',
  activeKey = null,
  nextDeviceChangeAt = 0,
  onOpenDeviceChangeOtp,
  purchasingPlanId = null,
  onRedeemKey,
  onSubmitPlanPayment,
  onBuyPlanWithWallet,
  onGoToWallet,
  onNotify,
}: RedeemAndTimerViewProps) {
  const activePlans = plans.filter((p) => p.active !== false);
  const [keyInput, setKeyInput] = useState('');
  const [redeeming, setRedeeming] = useState(false);
  const [selectedPlan, setSelectedPlan] = useState<PricingPlan | null>(
    activePlans.find((p) => p.popular) || activePlans[0] || null
  );
  const [txRef, setTxRef] = useState('');
  const [receiptDataUrl, setReceiptDataUrl] = useState('');
  const [submittingPayment, setSubmittingPayment] = useState(false);
  const [copiedCode, setCopiedCode] = useState('');

  useEffect(() => {
    if (!selectedPlan && activePlans.length > 0) {
      setSelectedPlan(activePlans.find((p) => p.popular) || activePlans[0]);
    }
  }, [activePlans, selectedPlan]);

  const timer = formatCountdownKm(currentUser.expiresAt, serverNowMs);
  const effectiveStatus: MembershipStatus = currentUser.banned
    ? 'SUSPENDED'
    : currentUser.expiresAt > serverNowMs
    ? 'ACTIVE'
    : currentUser.expiresAt > 0
    ? 'EXPIRED'
    : 'NONE';

  const statusBadgeClass =
    effectiveStatus === 'ACTIVE'
      ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
      : effectiveStatus === 'SUSPENDED'
      ? 'bg-red-500/15 border-red-500/35 text-red-300'
      : effectiveStatus === 'EXPIRED'
      ? 'bg-amber-500/15 border-amber-500/35 text-amber-300'
      : 'bg-white/5 border-white/15 text-[#9A9890]';

  const myPayments = payments
    .filter((p) => p.uid === currentUser.uid)
    .sort((a, b) => b.createdAt - a.createdAt);

  const handlePasteKey = async () => {
    const text = await pasteFromClipboard();
    if (text) {
      setKeyInput(text.toUpperCase());
      onNotify('បាន Paste Key រួចរាល់។', 'info');
    } else {
      onNotify('សូមចុច Ctrl+V / Paste ក្នុងប្រអប់ដោយផ្ទាល់។', 'info');
    }
  };

  const handleActivate = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleaned = keyInput.trim().toUpperCase();
    if (!cleaned) {
      onNotify('សូមបញ្ចូល License Key ជាមុនសិន។', 'error');
      return;
    }
    setRedeeming(true);
    try {
      await onRedeemKey(cleaned);
      setKeyInput('');
    } finally {
      setRedeeming(false);
    }
  };

  const handleReceiptChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const { dataUrl } = await readAndCompressImageAsDataUrl(file, 420_000, 1024);
      setReceiptDataUrl(dataUrl);
    } catch {
      onNotify('មិនអាចអានឯកសាររូបភាពបានទេ។', 'error');
    } finally {
      e.target.value = '';
    }
  };

  const handlePlanSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedPlan) return;
    if (!txRef.trim()) {
      onNotify('សូមបញ្ចូលលេខយោងប្រតិបត្តិការ។', 'error');
      return;
    }
    setSubmittingPayment(true);
    try {
      await onSubmitPlanPayment({
        plan: selectedPlan,
        txRef: txRef.trim(),
        receiptDataUrl,
      });
      setTxRef('');
      setReceiptDataUrl('');
    } finally {
      setSubmittingPayment(false);
    }
  };

  const handleCopyGenerated = async (code: string) => {
    const ok = await copyToClipboard(code);
    if (ok) {
      setCopiedCode(code);
      onNotify(`បានចម្លង Key ${code}`, 'success');
      setTimeout(() => setCopiedCode(''), 1800);
    }
  };

  const statusText = (s: PaymentSubmission['status']) =>
    s === 'APPROVED' ? 'បានអនុម័ត' : s === 'REJECTED' ? 'បានបដិសេធ' : 'កំពុងរង់ចាំ';

  const deviceStatusText =
    currentUser.role === 'ADMIN' || deviceBindingState === 'BYPASS_ADMIN'
      ? 'Admin (Multi-Device)'
      : deviceBindingState === 'BOUND_THIS_DEVICE'
      ? deviceLabel || 'ឧបករណ៍នេះ (Bound)'
      : deviceBindingState === 'BLOCKED_OTHER_DEVICE'
      ? 'ត្រូវបានចាក់សោ (ឧបករណ៍ផ្សេង)'
      : 'កំពុងផ្ទៀងផ្ទាត់...';

  return (
    <div className="max-w-6xl mx-auto space-y-8">
      {/* Account-Based Membership Card */}
      <div className="bg-[#111318] border border-white/10 rounded-xl p-6 space-y-5">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="space-y-2">
            <div className="flex flex-wrap items-center gap-2 text-xs text-[#9A9890]">
              <Clock className="w-4 h-4 text-[#D4A24C]" />
              <span>សមាជិកភាពគណនី (Account-Based Membership)</span>
              <span
                className={`px-2 py-0.5 rounded border font-mono text-[11px] font-semibold ${statusBadgeClass}`}
              >
                {effectiveStatus}
              </span>
            </div>
            <p className="font-mono text-3xl md:text-4xl font-bold text-[#F4F1EA] tabular-nums">
              {timer.active && !currentUser.banned
                ? `${timer.days} ថ្ងៃ ${String(timer.hours).padStart(2, '0')} ម៉ោង ${String(timer.minutes).padStart(2, '0')}:${String(timer.seconds).padStart(2, '0')}`
                : effectiveStatus === 'SUSPENDED'
                ? 'គណនីត្រូវបានផ្អាក'
                : 'ផុតកំណត់ / មិនទាន់បើក'}
            </p>
            <p className="text-xs text-[#9A9890]">
              {timer.active && !currentUser.banned
                ? 'សិទ្ធិទស្សនាត្រូវបានភ្ជាប់ផ្ទាល់ជាមួយគណនី Firebase របស់អ្នក (គណនាដោយ Server Clock)។'
                : 'សូមទិញកញ្ចប់ពីកាបូបលុយខាងក្រោមដើម្បីបើកសកម្មភ្លាមៗ ដោយមិនចាំបាច់បញ្ចូល Key ទេ។'}
            </p>
          </div>

          <div className="flex flex-col sm:items-end gap-2 shrink-0">
            <div className="flex items-center gap-2 text-xs text-[#D4A24C] bg-[#D4A24C]/10 border border-[#D4A24C]/30 rounded-lg px-4 py-2">
              <ShieldCheck className="w-4 h-4 shrink-0" />
              <span>{effectiveStatus === 'ACTIVE' ? 'សិទ្ធិទស្សនាកំពុងសកម្ម' : 'វីដេអូត្រូវបានចាក់សោ'}</span>
            </div>
            <div className="flex items-center gap-2 text-xs text-[#9A9890]">
              <Wallet className="w-3.5 h-3.5 text-[#D4A24C]" />
              <span>Wallet:</span>
              <span className="font-mono font-semibold text-[#F4F1EA] tabular-nums">
                {formatUsd(currentUser.walletBalance)}
              </span>
              {onGoToWallet && (
                <button
                  type="button"
                  onClick={onGoToWallet}
                  className="text-[#D4A24C] hover:underline ml-1"
                >
                  បញ្ចូលលុយ
                </button>
              )}
            </div>
          </div>
        </div>

        <div className="grid sm:grid-cols-2 lg:grid-cols-4 gap-3 pt-4 border-t border-white/10 text-xs">
          <div className="bg-[#090A0D] border border-white/10 rounded-lg p-3 space-y-1">
            <p className="text-[#9A9890]">កញ្ចប់បច្ចុប្បន្ន</p>
            <p className="text-sm font-semibold text-[#F4F1EA] truncate">
              {currentUser.membershipPlanName || (timer.active ? 'កញ្ចប់សកម្ម' : '—')}
            </p>
          </div>
          <div className="bg-[#090A0D] border border-white/10 rounded-lg p-3 space-y-1">
            <p className="text-[#9A9890]">ថ្ងៃចាប់ផ្តើម</p>
            <p className="text-sm font-medium text-[#F4F1EA] tabular-nums">
              {currentUser.membershipStartAt ? formatDateKm(currentUser.membershipStartAt) : '—'}
            </p>
          </div>
          <div className="bg-[#090A0D] border border-white/10 rounded-lg p-3 space-y-1">
            <p className="text-[#9A9890]">ថ្ងៃផុតកំណត់</p>
            <p className="text-sm font-medium text-[#F4F1EA] tabular-nums">
              {currentUser.expiresAt > 0 ? formatDateKm(currentUser.expiresAt) : '—'}
            </p>
          </div>
          <div className="bg-[#090A0D] border border-white/10 rounded-lg p-3 space-y-1">
            <p className="text-[#9A9890] flex items-center gap-1">
              <Smartphone className="w-3.5 h-3.5 text-[#D4A24C]" />
              <span>ឧបករណ៍ (1 Device)</span>
            </p>
            <p className="text-sm font-medium text-[#F4F1EA] truncate">{deviceStatusText}</p>
          </div>
        </div>

        {activeKey && (
          <div className="pt-4 border-t border-white/10 flex flex-col md:flex-row md:items-center justify-between gap-4 text-xs">
            <div className="space-y-1.5 min-w-0">
              <div className="flex flex-wrap items-center gap-2">
                <span className="text-[#9A9890]">Active License Key:</span>
                <span className="font-mono font-semibold text-[#D4A24C]">{activeKey.keyCode}</span>
                <span
                  className={`px-1.5 py-0.5 rounded border font-mono text-[10px] font-semibold ${
                    activeKey.status === 'ACTIVE'
                      ? 'bg-emerald-500/15 border-emerald-500/35 text-emerald-300'
                      : activeKey.status === 'SUSPENDED'
                      ? 'bg-amber-500/15 border-amber-500/35 text-amber-300'
                      : 'bg-red-500/15 border-red-500/35 text-red-300'
                  }`}
                >
                  {activeKey.status}
                </span>
                <span
                  className={`px-1.5 py-0.5 rounded border font-mono text-[10px] ${
                    activeKey.boundDeviceHash
                      ? activeKey.migratedAutoBound
                        ? 'bg-sky-500/15 border-sky-500/35 text-sky-300'
                        : 'bg-emerald-500/10 border-emerald-500/30 text-emerald-300'
                      : 'bg-white/5 border-white/15 text-[#9A9890]'
                  }`}
                >
                  {activeKey.boundDeviceHash
                    ? activeKey.migratedAutoBound
                      ? 'LEGACY AUTO-BOUND'
                      : 'BOUND'
                    : 'UNBOUND'}
                </span>
              </div>
              <p className="text-[#9A9890] flex flex-wrap items-center gap-x-3 gap-y-1 tabular-nums">
                <span>
                  សកម្មភាពចុងក្រោយ៖{' '}
                  {activeKey.lastActivityAt ? formatDateKm(activeKey.lastActivityAt) : '—'}
                </span>
                <span>
                  ប្តូរឧបករណ៍បន្ទាប់៖{' '}
                  <span className={nextDeviceChangeAt > serverNowMs ? 'text-amber-300 font-semibold' : 'text-emerald-300'}>
                    {nextDeviceChangeAt > serverNowMs
                      ? `${formatDateKm(nextDeviceChangeAt)} (${Math.max(
                          1,
                          Math.ceil((nextDeviceChangeAt - serverNowMs) / (24 * 60 * 60 * 1000))
                        )} ថ្ងៃទៀត)`
                      : 'អាចប្តូរបាន (1 ដង / 30 ថ្ងៃ)'}
                  </span>
                </span>
              </p>
            </div>
            {onOpenDeviceChangeOtp && activeKey.status === 'ACTIVE' && (
              <button
                type="button"
                onClick={onOpenDeviceChangeOtp}
                disabled={nextDeviceChangeAt > serverNowMs}
                className="min-h-[38px] px-4 rounded-lg bg-[#171A21] hover:bg-white/10 border border-[#D4A24C]/40 disabled:opacity-50 text-xs font-semibold text-[#D4A24C] flex items-center justify-center gap-1.5 whitespace-nowrap shrink-0"
              >
                <Mail className="w-3.5 h-3.5" />
                <span>ប្តូរឧបករណ៍ (Email OTP)</span>
              </button>
            )}
          </div>
        )}
      </div>

      {/* Membership Shop — Direct Instant Wallet Purchase / Renewal */}
      <div className="bg-[#111318] border border-white/10 rounded-xl p-6 space-y-5">
        <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-2">
          <div>
            <div className="flex items-center gap-2">
              <ShoppingBag className="w-5 h-5 text-[#D4A24C]" />
              <h3 className="text-lg font-bold text-[#F4F1EA]">
                ហាងសមាជិកភាព (Membership Shop)
              </h3>
            </div>
            <p className="text-xs text-[#9A9890] mt-1">
              ទិញផ្ទាល់ពីសមតុល្យ Wallet — បើកសកម្ម និងបន្តថ្ងៃដោយស្វ័យប្រវត្តិលើគណនី UID របស់អ្នកភ្លាមៗ។
            </p>
          </div>
          <span className="font-mono text-xs text-[#D4A24C] tabular-nums">
            សមតុល្យ៖ {formatUsd(currentUser.walletBalance)}
          </span>
        </div>

        {activePlans.length === 0 ? (
          <p className="text-sm text-[#9A9890] py-4">មិនទាន់មានកញ្ចប់សមាជិកភាពបើកលក់ទេ។</p>
        ) : (
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-4">
            {activePlans.map((plan) => {
              const canAfford =
                currentUser.walletBalance >= plan.priceUsd && !currentUser.banned;
              const isBusy = purchasingPlanId === plan.id;
              const anyBusy = purchasingPlanId !== null;
              const isCurrent = currentUser.membershipPlanId === plan.id && effectiveStatus === 'ACTIVE';
              return (
                <div
                  key={plan.id}
                  className={`rounded-xl border p-5 flex flex-col justify-between gap-4 ${
                    isCurrent
                      ? 'bg-[#D4A24C]/10 border-[#D4A24C]/60'
                      : 'bg-[#090A0D] border-white/10'
                  }`}
                >
                  <div className="space-y-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <p className="text-sm font-bold text-[#F4F1EA]">{plan.name}</p>
                      <span className="text-[11px] font-mono text-[#D4A24C]">
                        {plan.durationDays} ថ្ងៃ
                      </span>
                    </div>
                    <p className="font-mono text-3xl font-bold text-[#F4F1EA] tabular-nums">
                      {formatUsd(plan.priceUsd)}
                    </p>
                    {plan.description && (
                      <p className="text-xs text-[#9A9890] leading-relaxed">{plan.description}</p>
                    )}
                    {isCurrent && (
                      <p className="text-[11px] text-emerald-400 font-medium pt-1">
                        កញ្ចប់កំពុងសកម្ម · បន្តបន្ថែម +{plan.durationDays} ថ្ងៃ
                      </p>
                    )}
                  </div>

                  <button
                    type="button"
                    disabled={!canAfford || anyBusy}
                    onClick={() => onBuyPlanWithWallet(plan)}
                    className={`w-full min-h-[44px] px-4 rounded-lg text-xs font-semibold flex items-center justify-center gap-2 transition-colors ${
                      canAfford && !anyBusy
                        ? 'bg-[#D4A24C] hover:bg-[#E5B869] text-[#090A0D]'
                        : 'bg-[#171A21] border border-white/10 text-[#9A9890] cursor-not-allowed'
                    }`}
                  >
                    {isBusy ? (
                      <>
                        <Loader2 className="w-4 h-4 animate-spin" />
                        <span>កំពុងទិញ...</span>
                      </>
                    ) : currentUser.banned ? (
                      <span>គណនីត្រូវបានផ្អាក</span>
                    ) : !canAfford ? (
                      <span>សមតុល្យមិនគ្រប់ ({formatUsd(plan.priceUsd)})</span>
                    ) : effectiveStatus === 'ACTIVE' ? (
                      <span>បន្តកញ្ចប់ +{plan.durationDays} ថ្ងៃ</span>
                    ) : (
                      <span>ទិញ &amp; បើកសកម្មភ្លាម</span>
                    )}
                  </button>
                </div>
              );
            })}
          </div>
        )}
      </div>

      <div className="grid lg:grid-cols-[1fr_1.15fr] gap-6 items-start">
        <div className="space-y-6">
          <form
            onSubmit={handleActivate}
            className="bg-[#111318] border border-white/10 rounded-xl p-6 space-y-4"
          >
            <div className="flex items-center gap-2">
              <KeyRound className="w-5 h-5 text-[#D4A24C]" />
              <h3 className="text-lg font-bold text-[#F4F1EA]">បញ្ចូល Key (Paste &amp; Activate)</h3>
            </div>
            <p className="text-xs text-[#9A9890]">
              បិទភ្ជាប់ License Key ដែលអ្នកទទួលបានបន្ទាប់ពី Admin អនុម័ត (ឧ. <span className="font-mono text-[#F4F1EA]">KMV-30D-XXXX-XXXX</span>)។
            </p>
            <div className="flex gap-2">
              <input
                type="text"
                placeholder="KMV-30D-XXXX-XXXX"
                value={keyInput}
                onChange={(e) => setKeyInput(e.target.value.toUpperCase())}
                className="flex-1 min-h-[46px] bg-[#090A0D] border border-white/10 rounded-lg px-3.5 text-sm font-mono uppercase text-[#F4F1EA] focus:outline-none focus:border-[#D4A24C]"
              />
              <button
                type="button"
                onClick={handlePasteKey}
                className="min-h-[46px] px-4 rounded-lg bg-[#171A21] hover:bg-white/10 border border-white/10 text-xs font-medium text-[#F4F1EA] flex items-center gap-1.5 whitespace-nowrap shrink-0"
              >
                <ClipboardPaste className="w-4 h-4 text-[#D4A24C]" />
                <span>Paste</span>
              </button>
            </div>
            <button
              type="submit"
              disabled={redeeming}
              className="w-full min-h-[46px] rounded-lg bg-[#D4A24C] hover:bg-[#E5B869] disabled:opacity-60 text-[#090A0D] text-sm font-semibold transition-colors"
            >
              {redeeming ? 'កំពុងបើកដំណើរការ...' : 'បើកដំណើរការ Key'}
            </button>
          </form>

          <div className="bg-[#111318] border border-white/10 rounded-xl p-6 space-y-4">
            <h3 className="text-base font-bold text-[#F4F1EA]">សំណើបង់ប្រាក់ និង Key របស់ខ្ញុំ</h3>
            {myPayments.length === 0 ? (
              <p className="text-xs text-[#9A9890] py-4">មិនទាន់មានប្រវត្តិបង់ប្រាក់ទេ។</p>
            ) : (
              <div className="divide-y divide-white/10">
                {myPayments.map((pay) => (
                  <div key={pay.id} className="py-3.5 space-y-2">
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <p className="text-sm font-medium text-[#F4F1EA]">
                          {pay.type === 'TOPUP' ? 'បញ្ចូលលុយកាបូប' : pay.planName || 'កញ្ចប់ទស្សនា'}
                        </p>
                        <p className="text-xs text-[#9A9890] font-mono tabular-nums mt-0.5">
                          {pay.txRef} · {formatUsd(pay.amountUsd)} · {statusText(pay.status)}
                        </p>
                      </div>
                      <span className="text-[11px] text-[#9A9890] tabular-nums shrink-0">
                        {formatDateKm(pay.createdAt)}
                      </span>
                    </div>
                    {pay.generatedKey && (
                      <div className="flex items-center justify-between gap-2 bg-[#090A0D] border border-[#D4A24C]/30 rounded-lg px-3 py-2">
                        <span className="font-mono text-xs text-[#D4A24C] truncate">
                          {pay.generatedKey}
                        </span>
                        <div className="flex items-center gap-1.5 shrink-0">
                          <button
                            type="button"
                            onClick={() => handleCopyGenerated(pay.generatedKey)}
                            className="px-2.5 py-1 rounded bg-white/5 hover:bg-white/10 text-[11px] text-[#F4F1EA] flex items-center gap-1"
                          >
                            {copiedCode === pay.generatedKey ? (
                              <Check className="w-3 h-3 text-[#D4A24C]" />
                            ) : (
                              <Copy className="w-3 h-3" />
                            )}
                            <span>Copy</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setKeyInput(pay.generatedKey)}
                            className="px-2.5 py-1 rounded bg-[#D4A24C] text-[#090A0D] text-[11px] font-semibold"
                          >
                            ប្រើ Key
                          </button>
                        </div>
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>

        <div
          className={`bg-[#111318] border border-white/10 rounded-xl p-6 space-y-5 ${
            mode === 'timer' ? 'ring-1 ring-[#D4A24C]/30' : ''
          }`}
        >
          <div>
            <h3 className="text-lg font-bold text-[#F4F1EA]">ទិញកញ្ចប់ទស្សនាតាម KHQR</h3>
            <p className="text-xs text-[#9A9890] mt-1">
              ជ្រើសកញ្ចប់ → ស្កេន QR → ផ្ញើបង្កាន់ដៃ។ ពេល Admin អនុម័ត ប្រព័ន្ធនឹងបង្កើត Key ជូនស្វ័យប្រវត្តិ។
            </p>
          </div>

          <div className="grid sm:grid-cols-3 gap-3">
            {activePlans.map((plan) => {
              const active = selectedPlan?.id === plan.id;
              return (
                <button
                  key={plan.id}
                  type="button"
                  onClick={() => setSelectedPlan(plan)}
                  className={`p-3.5 rounded-xl border text-left transition-colors ${
                    active
                      ? 'bg-[#D4A24C]/12 border-[#D4A24C]'
                      : 'bg-[#171A21] border-white/10 hover:border-white/25'
                  }`}
                >
                  <p className="text-xs text-[#9A9890]">{plan.durationDays} ថ្ងៃ</p>
                  <p className="font-mono text-2xl font-bold text-[#F4F1EA] tabular-nums mt-0.5">
                    {formatUsd(plan.priceUsd)}
                  </p>
                  <p className="text-xs font-medium text-[#F4F1EA] mt-1 truncate">{plan.name}</p>
                </button>
              );
            })}
          </div>

          {selectedPlan && (
            <form onSubmit={handlePlanSubmit} className="space-y-4 pt-2">
              <div className="flex items-center justify-between bg-[#171A21] border border-white/10 rounded-lg px-4 py-3 text-sm">
                <div>
                  <p className="font-semibold text-[#F4F1EA]">{selectedPlan.name}</p>
                  <p className="text-xs text-[#9A9890]">{selectedPlan.description}</p>
                </div>
                {currentUser.walletBalance >= selectedPlan.priceUsd && !currentUser.banned && (
                  <button
                    type="button"
                    disabled={purchasingPlanId !== null}
                    onClick={() => onBuyPlanWithWallet(selectedPlan)}
                    className="min-h-[38px] px-3 rounded-lg bg-[#D4A24C] hover:bg-[#E5B869] disabled:opacity-60 text-[#090A0D] text-xs font-semibold whitespace-nowrap shrink-0 ml-2"
                  >
                    {purchasingPlanId === selectedPlan.id ? 'កំពុងទិញ...' : 'ទិញពីកាបូប'}
                  </button>
                )}
              </div>

              <KhqrPanel
                settings={settings}
                amountUsd={selectedPlan.priceUsd}
                label={`${selectedPlan.name} (${selectedPlan.durationDays} ថ្ងៃ)`}
              />

              <div className="grid sm:grid-cols-2 gap-3">
                <div>
                  <label className="text-xs text-[#9A9890] block mb-1.5">
                    លេខយោងប្រតិបត្តិការ (txRef)
                  </label>
                  <input
                    type="text"
                    required
                    placeholder="ឧ. ABA-889911"
                    value={txRef}
                    onChange={(e) => setTxRef(e.target.value)}
                    className="w-full min-h-[44px] bg-[#090A0D] border border-white/10 rounded-lg px-3.5 text-sm text-[#F4F1EA] focus:outline-none focus:border-[#D4A24C]"
                  />
                </div>
                <div>
                  <label className="text-xs text-[#9A9890] block mb-1.5">
                    បង្កាន់ដៃ (Screenshot)
                  </label>
                  <label className="flex items-center justify-center gap-2 min-h-[44px] px-3 rounded-lg border border-dashed border-white/20 hover:border-[#D4A24C]/60 bg-[#090A0D] text-xs text-[#9A9890] hover:text-[#F4F1EA] cursor-pointer">
                    {receiptDataUrl ? (
                      <>
                        <CheckCircle2 className="w-4 h-4 text-[#D4A24C]" />
                        <span className="text-[#F4F1EA] truncate">បានភ្ជាប់រូបភាព</span>
                      </>
                    ) : (
                      <>
                        <Upload className="w-4 h-4" />
                        <span>ផ្ទុករូបភាព</span>
                      </>
                    )}
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={handleReceiptChange}
                    />
                  </label>
                </div>
              </div>

              <button
                type="submit"
                disabled={submittingPayment}
                className="w-full min-h-[46px] rounded-lg bg-[#D4A24C] hover:bg-[#E5B869] disabled:opacity-60 text-[#090A0D] text-sm font-semibold transition-colors"
              >
                {submittingPayment
                  ? 'កំពុងផ្ញើ...'
                  : `ផ្ញើសំណើទិញ ${selectedPlan.name} (${formatUsd(selectedPlan.priceUsd)})`}
              </button>
            </form>
          )}
        </div>
      </div>

      <SupportCard variant="compact" onNotify={onNotify} />
    </div>
  );
}
