import { useState } from 'react';
import { Wallet, Upload, CheckCircle2, ArrowUpRight, ArrowDownLeft, KeyRound, ShoppingBag, Loader2 } from 'lucide-react';
import type {
  AppSettings,
  PricingPlan,
  UserProfile,
  WalletTransaction,
} from '../types/vault';
import { formatDateKm, formatUsd, readAndCompressImageAsDataUrl } from '../lib/driveUtils';
import { KhqrPanel } from './KhqrPanel';
import { SupportCard } from './SupportCard';

interface WalletViewProps {
  currentUser: UserProfile;
  settings: AppSettings;
  plans: PricingPlan[];
  transactions: WalletTransaction[];
  serverNowMs: number;
  purchasingPlanId?: string | null;
  onSubmitTopup: (payload: {
    amountUsd: number;
    txRef: string;
    receiptDataUrl: string;
  }) => Promise<void>;
  onBuyPlanWithWallet: (plan: PricingPlan) => Promise<void>;
  onGoToShop?: () => void;
  onNotify: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export function WalletView({
  currentUser,
  settings,
  plans,
  transactions,
  serverNowMs,
  purchasingPlanId = null,
  onSubmitTopup,
  onBuyPlanWithWallet,
  onGoToShop,
  onNotify,
}: WalletViewProps) {
  const [amountUsd, setAmountUsd] = useState('5');
  const [txRef, setTxRef] = useState('');
  const [receiptDataUrl, setReceiptDataUrl] = useState('');
  const [submitting, setSubmitting] = useState(false);

  const numericAmount = Math.max(0.5, Number(amountUsd) || 0);
  const myTransactions = transactions
    .filter((t) => t.uid === currentUser.uid)
    .sort((a, b) => b.createdAt - a.createdAt);

  const activePlans = plans.filter((p) => p.active !== false);

  const handleFileChange = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    try {
      const { dataUrl } = await readAndCompressImageAsDataUrl(file, 420_000, 1024);
      setReceiptDataUrl(dataUrl);
    } catch {
      onNotify('មិនអាចផ្ទុករូបភាពបានទេ។', 'error');
    } finally {
      e.target.value = '';
    }
  };

  const handleTopupSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!txRef.trim()) {
      onNotify('សូមបញ្ចូលលេខយោងប្រតិបត្តិការ (Ref)។', 'error');
      return;
    }
    setSubmitting(true);
    try {
      await onSubmitTopup({
        amountUsd: numericAmount,
        txRef: txRef.trim(),
        receiptDataUrl,
      });
      setTxRef('');
      setReceiptDataUrl('');
    } finally {
      setSubmitting(false);
    }
  };

  const isMembershipActive = currentUser.expiresAt > serverNowMs && !currentUser.banned;
  const txKindLabel = (kind: WalletTransaction['kind']) => {
    switch (kind) {
      case 'TOPUP':
        return 'បញ្ចូលលុយ (Top-Up)';
      case 'PLAN_BUY':
        return 'ទិញ/បន្តកញ្ចប់ (Membership)';
      case 'KEY_REDEEM':
        return 'ប្រើ License Key';
      case 'ADMIN_ADJUST':
        return 'Admin កែសម្រួល';
      default:
        return kind;
    }
  };

  return (
    <div className="max-w-6xl mx-auto space-y-8">
      <div className="bg-[#111318] border border-white/10 rounded-xl p-6 space-y-6">
        <div className="flex flex-col md:flex-row md:items-center justify-between gap-4">
          <div className="space-y-1">
            <div className="flex items-center gap-2 text-xs text-[#9A9890]">
              <Wallet className="w-4 h-4 text-[#D4A24C]" />
              <span>សមតុល្យកាបូបលុយ (Wallet Balance)</span>
            </div>
            <p className="font-mono text-4xl font-bold text-[#F4F1EA] tabular-nums">
              {formatUsd(currentUser.walletBalance)}
            </p>
            <p className="text-xs text-[#9A9890]">
              ប្រើសមតុល្យនេះដើម្បីទិញ ឬបន្តកញ្ចប់សមាជិកភាពភ្លាមៗ ដោយមិនចាំបាច់បញ្ចូល Key ទេ។
            </p>
          </div>

          {onGoToShop && (
            <button
              type="button"
              onClick={onGoToShop}
              className="min-h-[42px] px-4 rounded-lg bg-[#171A21] hover:bg-white/10 border border-[#D4A24C]/40 text-xs font-semibold text-[#D4A24C] flex items-center justify-center gap-2 whitespace-nowrap shrink-0 transition-colors"
            >
              <ShoppingBag className="w-4 h-4" />
              <span>មើលហាងសមាជិកភាព (Membership Shop)</span>
            </button>
          )}
        </div>

        {activePlans.length > 0 && (
          <div className="grid sm:grid-cols-2 lg:grid-cols-3 gap-3 pt-2 border-t border-white/10">
            {activePlans.map((plan) => {
              const canAfford =
                currentUser.walletBalance >= plan.priceUsd && !currentUser.banned;
              const isBusy = purchasingPlanId === plan.id;
              const anyBusy = purchasingPlanId !== null;
              return (
                <button
                  key={plan.id}
                  type="button"
                  disabled={!canAfford || anyBusy}
                  onClick={() => onBuyPlanWithWallet(plan)}
                  className={`min-h-[82px] px-4 py-3 rounded-xl border text-left transition-colors flex flex-col justify-between ${
                    canAfford && !anyBusy
                      ? 'bg-[#171A21] border-[#D4A24C]/40 hover:bg-[#D4A24C]/15 text-[#F4F1EA]'
                      : 'bg-[#0D0F14] border-white/10 text-[#9A9890] opacity-65 cursor-not-allowed'
                  }`}
                >
                  <div className="flex items-start justify-between gap-2 w-full">
                    <div className="min-w-0">
                      <p className="text-xs font-medium text-[#F4F1EA] truncate">{plan.name}</p>
                      <p className="text-[11px] text-[#9A9890]">{plan.durationDays} ថ្ងៃ</p>
                    </div>
                    <p className="font-mono text-base font-bold tabular-nums text-[#D4A24C] shrink-0">
                      {formatUsd(plan.priceUsd)}
                    </p>
                  </div>
                  <p className="text-[11px] text-[#D4A24C] mt-2 flex items-center gap-1.5 font-medium">
                    {isBusy ? (
                      <>
                        <Loader2 className="w-3.5 h-3.5 animate-spin" />
                        <span>កំពុងដំណើរការ...</span>
                      </>
                    ) : !canAfford ? (
                      <span className="text-[#9A9890]">
                        {currentUser.banned ? 'គណនីត្រូវបានផ្អាក' : 'សមតុល្យមិនគ្រប់'}
                      </span>
                    ) : isMembershipActive ? (
                      <span>បន្តកញ្ចប់ (+{plan.durationDays} ថ្ងៃ)</span>
                    ) : (
                      <span>ទិញ &amp; បើកសកម្មភ្លាម</span>
                    )}
                  </p>
                </button>
              );
            })}
          </div>
        )}
      </div>

      <div className="grid lg:grid-cols-2 gap-6 items-start">
        <form
          onSubmit={handleTopupSubmit}
          className="bg-[#111318] border border-white/10 rounded-xl p-6 space-y-5"
        >
          <div>
            <h3 className="text-lg font-bold text-[#F4F1EA]">បញ្ចូលលុយតាម KHQR (Top-Up)</h3>
            <p className="text-xs text-[#9A9890] mt-1">
              ស្កេន QR បង់ប្រាក់ រួចផ្ញើលេខយោង និងរូបបង្កាន់ដៃ។ Admin នឹងអនុម័តបញ្ចូលសមតុល្យជូនអ្នក។
            </p>
          </div>

          <div className="flex flex-wrap gap-2">
            {['1', '2', '5', '10', '20'].map((val) => (
              <button
                key={val}
                type="button"
                onClick={() => setAmountUsd(val)}
                className={`min-h-[38px] px-4 rounded-lg font-mono text-sm tabular-nums transition-colors ${
                  amountUsd === val
                    ? 'bg-[#D4A24C] text-[#090A0D] font-bold'
                    : 'bg-[#171A21] border border-white/10 text-[#F4F1EA] hover:bg-white/10'
                }`}
              >
                ${val}
              </button>
            ))}
          </div>

          <KhqrPanel
            settings={settings}
            amountUsd={numericAmount}
            label={`TOPUP · ${currentUser.email}`}
          />

          <div className="space-y-3">
            <div>
              <label className="text-xs text-[#9A9890] block mb-1.5">ចំនួនទឹកប្រាក់ (USD)</label>
              <input
                type="number"
                min="0.5"
                step="0.5"
                value={amountUsd}
                onChange={(e) => setAmountUsd(e.target.value)}
                className="w-full min-h-[44px] bg-[#090A0D] border border-white/10 rounded-lg px-3.5 text-sm font-mono text-[#F4F1EA] focus:outline-none focus:border-[#D4A24C]"
              />
            </div>

            <div>
              <label className="text-xs text-[#9A9890] block mb-1.5">លេខយោងប្រតិបត្តិការ (txRef)</label>
              <input
                type="text"
                required
                placeholder="ឧ. ABA-20261227-1234"
                value={txRef}
                onChange={(e) => setTxRef(e.target.value)}
                className="w-full min-h-[44px] bg-[#090A0D] border border-white/10 rounded-lg px-3.5 text-sm text-[#F4F1EA] focus:outline-none focus:border-[#D4A24C]"
              />
            </div>

            <div>
              <label className="text-xs text-[#9A9890] block mb-1.5">បង្កាន់ដៃបង់ប្រាក់ (Screenshot)</label>
              <label className="flex items-center justify-center gap-2 min-h-[46px] px-4 rounded-lg border border-dashed border-white/20 hover:border-[#D4A24C]/60 bg-[#090A0D] text-sm text-[#9A9890] hover:text-[#F4F1EA] cursor-pointer transition-colors">
                {receiptDataUrl ? (
                  <>
                    <CheckCircle2 className="w-4 h-4 text-[#D4A24C]" />
                    <span className="text-[#F4F1EA]">បានជ្រើសរូបភាពរួចរាល់</span>
                  </>
                ) : (
                  <>
                    <Upload className="w-4 h-4" />
                    <span>ផ្ទុករូបភាពបង្កាន់ដៃ</span>
                  </>
                )}
                <input type="file" accept="image/*" className="hidden" onChange={handleFileChange} />
              </label>
            </div>
          </div>

          <button
            type="submit"
            disabled={submitting}
            className="w-full min-h-[46px] rounded-lg bg-[#D4A24C] hover:bg-[#E5B869] disabled:opacity-60 text-[#090A0D] text-sm font-semibold transition-colors"
          >
            {submitting ? 'កំពុងផ្ញើ...' : `ផ្ញើសំណើបញ្ចូលលុយ ${formatUsd(numericAmount)}`}
          </button>
        </form>

        <div className="bg-[#111318] border border-white/10 rounded-xl p-6 space-y-4">
          <div className="flex items-center justify-between border-b border-white/10 pb-3">
            <h3 className="text-lg font-bold text-[#F4F1EA]">ប្រវត្តិប្រតិបត្តិការ</h3>
            <span className="text-xs text-[#9A9890] tabular-nums">{myTransactions.length} ប្រតិបត្តិការ</span>
          </div>

          {myTransactions.length === 0 ? (
            <p className="text-sm text-[#9A9890] py-8 text-center">មិនទាន់មានប្រតិបត្តិការនៅឡើយទេ។</p>
          ) : (
            <div className="divide-y divide-white/10">
              {myTransactions.map((tx) => {
                const isCredit = tx.amountUsd > 0;
                const Icon =
                  tx.kind === 'KEY_REDEEM'
                    ? KeyRound
                    : isCredit
                    ? ArrowDownLeft
                    : ArrowUpRight;
                return (
                  <div key={tx.id} className="py-3.5 flex items-center justify-between gap-3">
                    <div className="flex items-center gap-3 min-w-0">
                      <div className="w-9 h-9 rounded-lg bg-[#171A21] border border-white/10 flex items-center justify-center shrink-0">
                        <Icon
                          className={`w-4 h-4 ${
                            tx.kind === 'KEY_REDEEM'
                              ? 'text-[#D4A24C]'
                              : isCredit
                              ? 'text-emerald-400'
                              : 'text-amber-300'
                          }`}
                        />
                      </div>
                      <div className="min-w-0">
                        <p className="text-sm text-[#F4F1EA] truncate">{tx.note}</p>
                        <p className="text-xs text-[#9A9890] tabular-nums mt-0.5">
                          {txKindLabel(tx.kind)} · {formatDateKm(tx.createdAt)}
                        </p>
                      </div>
                    </div>
                    <span
                      className={`font-mono text-sm font-semibold tabular-nums shrink-0 ${
                        tx.amountUsd === 0
                          ? 'text-[#9A9890]'
                          : isCredit
                          ? 'text-emerald-400'
                          : 'text-[#F4F1EA]'
                      }`}
                    >
                      {tx.amountUsd > 0 ? `+${formatUsd(tx.amountUsd)}` : tx.amountUsd < 0 ? formatUsd(tx.amountUsd) : 'KEY'}
                    </span>
                  </div>
                );
              })}
            </div>
          )}
        </div>
      </div>

      <SupportCard variant="compact" onNotify={onNotify} />
    </div>
  );
}
