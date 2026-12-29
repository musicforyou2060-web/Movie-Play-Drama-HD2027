import { useState } from 'react';
import { Check, Copy, ExternalLink, Headphones, Phone, Send } from 'lucide-react';
import { copyToClipboard } from '../lib/driveUtils';
import {
  SUPPORT_PHONE_NUMBER,
  SUPPORT_PHONE_TEL,
  SUPPORT_TELEGRAM_DISPLAY,
  SUPPORT_TELEGRAM_URL,
} from '../lib/defaults';

interface SupportCardProps {
  variant?: 'card' | 'compact';
  onNotify?: (msg: string, tone?: 'info' | 'success' | 'error') => void;
}

export function SupportCard({ variant = 'card', onNotify }: SupportCardProps) {
  const [copiedField, setCopiedField] = useState<'telegram' | 'phone' | null>(null);

  const handleCopy = async (field: 'telegram' | 'phone', value: string, label: string) => {
    const ok = await copyToClipboard(value);
    if (ok) {
      setCopiedField(field);
      onNotify?.(`បានចម្លង ${label} (${value})`, 'success');
      setTimeout(() => setCopiedField(null), 1800);
    }
  };

  if (variant === 'compact') {
    return (
      <div className="bg-[#111318] border border-white/10 rounded-xl p-4 sm:p-5 flex flex-col sm:flex-row sm:items-center justify-between gap-4 text-left">
        <div className="flex items-start sm:items-center gap-3">
          <div className="w-10 h-10 rounded-xl bg-[#D4A24C]/12 border border-[#D4A24C]/30 flex items-center justify-center shrink-0">
            <Headphones className="w-5 h-5 text-[#D4A24C]" />
          </div>
          <div className="space-y-0.5">
            <p className="text-sm font-semibold text-[#F4F1EA]">ជំនួយអតិថិជន (Support)</p>
            <p className="text-xs text-[#9A9890]">
              ទាក់ទង Telegram ឬទូរស័ព្ទផ្ទាល់សម្រាប់ជំនួយភ្លាមៗ
            </p>
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-2 shrink-0">
          <a
            href={SUPPORT_TELEGRAM_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="min-h-[40px] px-3.5 rounded-lg bg-[#229ED9]/15 hover:bg-[#229ED9]/25 border border-[#229ED9]/40 text-sky-300 text-xs font-semibold flex items-center gap-1.5 transition-colors"
          >
            <Send className="w-3.5 h-3.5 shrink-0" />
            <span className="font-mono">{SUPPORT_TELEGRAM_DISPLAY}</span>
            <ExternalLink className="w-3 h-3 opacity-75 shrink-0" />
          </a>

          <a
            href={SUPPORT_PHONE_TEL}
            className="min-h-[40px] px-3.5 rounded-lg bg-[#D4A24C]/15 hover:bg-[#D4A24C]/25 border border-[#D4A24C]/40 text-[#D4A24C] text-xs font-semibold flex items-center gap-1.5 transition-colors"
          >
            <Phone className="w-3.5 h-3.5 shrink-0" />
            <span className="font-mono tabular-nums">{SUPPORT_PHONE_NUMBER}</span>
          </a>
        </div>
      </div>
    );
  }

  return (
    <section className="bg-[#111318] border border-white/10 rounded-2xl p-5 sm:p-6 space-y-5">
      <div className="flex flex-col sm:flex-row sm:items-center justify-between gap-3 border-b border-white/10 pb-4">
        <div className="flex items-center gap-3">
          <div className="w-11 h-11 rounded-xl bg-[#D4A24C]/15 border border-[#D4A24C]/35 flex items-center justify-center shrink-0">
            <Headphones className="w-5 h-5 text-[#D4A24C]" />
          </div>
          <div>
            <h2 className="text-lg font-bold text-[#F4F1EA]">ផ្នែកជំនួយអតិថិជន (Support)</h2>
            <p className="text-xs text-[#9A9890]">
              ត្រូវការជំនួយទិញកញ្ចប់ បញ្ចូលលុយ ប្រើ Key ឬបញ្ហាផ្សេងៗ សូមទាក់ទងមកកាន់ Admin៖
            </p>
          </div>
        </div>
      </div>

      <div className="grid sm:grid-cols-2 gap-3.5">
        <div className="bg-[#090A0D] border border-white/10 rounded-xl p-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-lg bg-[#229ED9]/15 border border-[#229ED9]/35 flex items-center justify-center shrink-0">
              <Send className="w-4 h-4 text-sky-300" />
            </div>
            <div className="min-w-0">
              <p className="text-xs text-[#9A9890]">Telegram Support</p>
              <a
                href={SUPPORT_TELEGRAM_URL}
                target="_blank"
                rel="noopener noreferrer"
                className="font-mono text-sm font-semibold text-sky-300 hover:underline truncate block"
              >
                {SUPPORT_TELEGRAM_DISPLAY}
              </a>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => handleCopy('telegram', SUPPORT_TELEGRAM_URL, 'Telegram')}
              aria-label="ចម្លងតំណ Telegram"
              className="min-h-[38px] px-2.5 rounded-lg bg-[#171A21] hover:bg-white/10 border border-white/10 text-xs text-[#9A9890] hover:text-[#F4F1EA] flex items-center gap-1 transition-colors"
            >
              {copiedField === 'telegram' ? (
                <Check className="w-3.5 h-3.5 text-emerald-400" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              <span className="hidden sm:inline">ចម្លង</span>
            </button>
            <a
              href={SUPPORT_TELEGRAM_URL}
              target="_blank"
              rel="noopener noreferrer"
              className="min-h-[38px] px-3.5 rounded-lg bg-[#229ED9] hover:bg-[#29ACEA] text-white text-xs font-semibold flex items-center gap-1.5 transition-colors"
            >
              <span>ឆាតឥឡូវ</span>
              <ExternalLink className="w-3.5 h-3.5" />
            </a>
          </div>
        </div>

        <div className="bg-[#090A0D] border border-white/10 rounded-xl p-4 flex items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <div className="w-10 h-10 rounded-lg bg-[#D4A24C]/15 border border-[#D4A24C]/35 flex items-center justify-center shrink-0">
              <Phone className="w-4 h-4 text-[#D4A24C]" />
            </div>
            <div className="min-w-0">
              <p className="text-xs text-[#9A9890]">លេខទូរស័ព្ទទំនាក់ទំនង</p>
              <a
                href={SUPPORT_PHONE_TEL}
                className="font-mono text-sm font-semibold text-[#F4F1EA] hover:text-[#D4A24C] tabular-nums block"
              >
                {SUPPORT_PHONE_NUMBER}
              </a>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              onClick={() => handleCopy('phone', SUPPORT_PHONE_NUMBER, 'លេខទូរស័ព្ទ')}
              aria-label="ចម្លងលេខទូរស័ព្ទ"
              className="min-h-[38px] px-2.5 rounded-lg bg-[#171A21] hover:bg-white/10 border border-white/10 text-xs text-[#9A9890] hover:text-[#F4F1EA] flex items-center gap-1 transition-colors"
            >
              {copiedField === 'phone' ? (
                <Check className="w-3.5 h-3.5 text-emerald-400" />
              ) : (
                <Copy className="w-3.5 h-3.5" />
              )}
              <span className="hidden sm:inline">ចម្លង</span>
            </button>
            <a
              href={SUPPORT_PHONE_TEL}
              className="min-h-[38px] px-3.5 rounded-lg bg-[#D4A24C] hover:bg-[#E5B869] text-[#090A0D] text-xs font-semibold flex items-center gap-1.5 transition-colors"
            >
              <Phone className="w-3.5 h-3.5" />
              <span>ហៅឥឡូវ</span>
            </a>
          </div>
        </div>
      </div>
    </section>
  );
}
