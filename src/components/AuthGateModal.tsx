import { useEffect, useState } from 'react';
import { LogIn, UserPlus, Lock, Mail, Eye, EyeOff, X } from 'lucide-react';

const REMEMBER_STORAGE_KEY = 'kdv_remembered_auth_v1';

interface RememberedAuthData {
  rememberMe: boolean;
  lastEmail: string;
  lastDisplayName: string;
  recentEmails: string[];
}

function loadRememberedAuth(): RememberedAuthData {
  try {
    const raw = localStorage.getItem(REMEMBER_STORAGE_KEY);
    if (!raw) {
      return { rememberMe: true, lastEmail: '', lastDisplayName: '', recentEmails: [] };
    }
    const parsed = JSON.parse(raw) as Partial<RememberedAuthData>;
    const recent = Array.isArray(parsed.recentEmails)
      ? parsed.recentEmails.filter((e): e is string => typeof e === 'string' && Boolean(e)).slice(0, 3)
      : [];
    return {
      rememberMe: parsed.rememberMe !== false,
      lastEmail: typeof parsed.lastEmail === 'string' ? parsed.lastEmail : recent[0] || '',
      lastDisplayName: typeof parsed.lastDisplayName === 'string' ? parsed.lastDisplayName : '',
      recentEmails: recent,
    };
  } catch {
    return { rememberMe: true, lastEmail: '', lastDisplayName: '', recentEmails: [] };
  }
}

function saveRememberedAuth(data: RememberedAuthData) {
  try {
    localStorage.setItem(REMEMBER_STORAGE_KEY, JSON.stringify(data));
  } catch {
    // Ignore storage access errors in restricted iframes
  }
}

async function storeBrowserCredential(email: string, password: string, name?: string) {
  try {
    const w = window as unknown as {
      PasswordCredential?: new (data: { id: string; password: string; name?: string }) => Credential;
    };
    if (w.PasswordCredential && navigator.credentials?.store) {
      const cred = new w.PasswordCredential({
        id: email,
        password,
        ...(name ? { name } : {}),
      });
      await navigator.credentials.store(cred);
    }
  } catch {
    // Browser may skip Credential Management API inside iframes
  }
}

interface AuthGateModalProps {
  open: boolean;
  onClose?: () => void;
  allowClose?: boolean;
  isInvitedSession: boolean;
  refCode: string;
  authBusy: boolean;
  authError: string;
  onGoogleLogin: (rememberMe: boolean) => void;
  onEmailAuth: (
    mode: 'signin' | 'signup',
    email: string,
    password: string,
    displayName: string,
    rememberMe: boolean
  ) => Promise<boolean> | void;
}

export function AuthGateModal({
  open,
  onClose,
  allowClose = true,
  isInvitedSession,
  refCode,
  authBusy,
  authError,
  onGoogleLogin,
  onEmailAuth,
}: AuthGateModalProps) {
  const [saved] = useState<RememberedAuthData>(() => loadRememberedAuth());
  const [mode, setMode] = useState<'signin' | 'signup'>('signin');
  const [displayName, setDisplayName] = useState(saved.lastDisplayName);
  const [email, setEmail] = useState(saved.lastEmail);
  const [password, setPassword] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [rememberMe, setRememberMe] = useState(saved.rememberMe);
  const [recentEmails, setRecentEmails] = useState<string[]>(saved.recentEmails);

  // Sync remembered email/name as user types when Remember Me is enabled
  useEffect(() => {
    if (!rememberMe) {
      saveRememberedAuth({
        rememberMe: false,
        lastEmail: '',
        lastDisplayName: '',
        recentEmails,
      });
      return;
    }
    const trimmedEmail = email.trim();
    const timer = setTimeout(() => {
      saveRememberedAuth({
        rememberMe: true,
        lastEmail: trimmedEmail,
        lastDisplayName: displayName.trim(),
        recentEmails,
      });
    }, 350);
    return () => clearTimeout(timer);
  }, [rememberMe, email, displayName, recentEmails]);

  // Offer browser Password Manager autofill once when modal opens in sign-in mode
  useEffect(() => {
    if (!open || mode !== 'signin') return;
    let active = true;
    const tryAutofill = async () => {
      try {
        if (!navigator.credentials?.get) return;
        const cred = (await navigator.credentials.get({
          password: true,
          mediation: 'silent',
        } as CredentialRequestOptions)) as { id?: string; password?: string } | null;
        if (!active || !cred?.id) return;
        setEmail((prev) => prev || cred.id || '');
        if (cred.password) setPassword((prev) => prev || cred.password || '');
      } catch {
        // Silent autofill not supported or blocked in iframe
      }
    };
    tryAutofill();
    return () => {
      active = false;
    };
  }, [open, mode]);

  if (!open) return null;

  const removeRecentEmail = (target: string) => {
    const next = recentEmails.filter((item) => item !== target);
    setRecentEmails(next);
    if (email.trim() === target) setEmail('');
    saveRememberedAuth({
      rememberMe,
      lastEmail: email.trim() === target ? next[0] || '' : email.trim(),
      lastDisplayName: displayName.trim(),
      recentEmails: next,
    });
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanEmail = email.trim();
    const cleanName = displayName.trim();

    if (rememberMe && cleanEmail) {
      const nextRecent = [cleanEmail, ...recentEmails.filter((item) => item !== cleanEmail)].slice(0, 3);
      setRecentEmails(nextRecent);
      saveRememberedAuth({
        rememberMe: true,
        lastEmail: cleanEmail,
        lastDisplayName: cleanName,
        recentEmails: nextRecent,
      });
    }

    const ok = await onEmailAuth(mode, cleanEmail, password, cleanName, rememberMe);
    if (ok && rememberMe && cleanEmail && password) {
      await storeBrowserCredential(cleanEmail, password, cleanName || undefined);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/85 backdrop-blur-sm p-4">
      <div className="bg-[#111318] border border-white/10 rounded-xl w-full max-w-md p-6 space-y-5">
        <div className="flex items-start justify-between gap-4">
          <div>
            <h3 className="text-xl font-bold text-[#F4F1EA]">
              {mode === 'signin' ? 'ចូលគណនី Khmer Drama Vault' : 'បង្កើតគណនីថ្មី'}
            </h3>
            <p className="text-sm text-[#9A9890] mt-1">
              ចូលគណនីដោយអ៊ីមែល ឬ Google ដើម្បីរក្សាទុកទិន្នន័យលើគ្រប់ឧបករណ៍។
            </p>
          </div>
          {allowClose && onClose && (
            <button
              type="button"
              onClick={onClose}
              className="min-h-[36px] px-2.5 text-sm text-[#9A9890] hover:text-[#F4F1EA] rounded-md transition-colors"
            >
              បិទ
            </button>
          )}
        </div>

        {isInvitedSession && (
          <div className="bg-[#171A21] border border-[#D4A24C]/35 rounded-lg p-3.5 flex items-start gap-2.5 text-xs text-[#F4F1EA]">
            <Lock className="w-4 h-4 text-[#D4A24C] shrink-0 mt-0.5" />
            <span>
              អ្នកបានចូលតាមតំណ Invite {refCode ? `(${refCode})` : ''}។ គណនីថ្មីនឹងត្រូវបានបង្កើតជា <strong className="text-[#D4A24C]">USER</strong> ដោយស្វ័យប្រវត្តិ (សមតុល្យ $0)។
            </span>
          </div>
        )}

        {authError && (
          <div className="bg-red-500/10 border border-red-500/30 rounded-lg p-3 text-xs text-red-200 leading-relaxed">
            {authError}
          </div>
        )}

        {/* Mode Tabs */}
        <div className="grid grid-cols-2 gap-1 p-1 bg-[#090A0D] border border-white/10 rounded-lg">
          <button
            type="button"
            onClick={() => setMode('signin')}
            className={`min-h-[38px] rounded-md text-xs font-semibold transition-colors ${
              mode === 'signin'
                ? 'bg-[#D4A24C] text-[#090A0D]'
                : 'text-[#9A9890] hover:text-[#F4F1EA]'
            }`}
          >
            ចូលគណនី
          </button>
          <button
            type="button"
            onClick={() => setMode('signup')}
            className={`min-h-[38px] rounded-md text-xs font-semibold transition-colors ${
              mode === 'signup'
                ? 'bg-[#D4A24C] text-[#090A0D]'
                : 'text-[#9A9890] hover:text-[#F4F1EA]'
            }`}
          >
            ចុះឈ្មោះថ្មី
          </button>
        </div>

        <form onSubmit={handleSubmit} autoComplete="on" method="post" className="space-y-3">
          {mode === 'signup' && (
            <div className="space-y-1">
              <label htmlFor="auth-display-name" className="text-xs text-[#9A9890]">
                ឈ្មោះបង្ហាញ
              </label>
              <input
                id="auth-display-name"
                name="name"
                type="text"
                autoComplete="name"
                required
                placeholder="ឧ. សុភ័ក្រ្ត"
                value={displayName}
                onChange={(e) => setDisplayName(e.target.value)}
                className="w-full min-h-[44px] bg-[#090A0D] border border-white/10 rounded-lg px-3.5 text-sm text-[#F4F1EA] focus:outline-none focus:border-[#D4A24C]"
              />
            </div>
          )}

          <div className="space-y-1.5">
            <label htmlFor="auth-email" className="text-xs text-[#9A9890]">
              អ៊ីមែល
            </label>
            <div className="relative">
              <Mail className="w-4 h-4 text-[#9A9890] absolute left-3.5 top-1/2 -translate-y-1/2" />
              <input
                id="auth-email"
                name="email"
                type="email"
                autoComplete="username email"
                required
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                className="w-full min-h-[44px] bg-[#090A0D] border border-white/10 rounded-lg pl-10 pr-3.5 text-sm text-[#F4F1EA] focus:outline-none focus:border-[#D4A24C]"
              />
            </div>

            {recentEmails.length > 0 && (
              <div className="flex flex-wrap gap-1.5 pt-0.5">
                {recentEmails.map((item) => (
                  <div
                    key={item}
                    className={`inline-flex items-center gap-1 rounded-md border text-[11px] pl-2 pr-1 py-0.5 transition-colors ${
                      email.trim() === item
                        ? 'bg-[#D4A24C]/15 border-[#D4A24C]/50 text-[#D4A24C]'
                        : 'bg-[#090A0D] border-white/10 text-[#9A9890] hover:text-[#F4F1EA]'
                    }`}
                  >
                    <button
                      type="button"
                      onClick={() => setEmail(item)}
                      className="truncate max-w-[180px]"
                    >
                      {item}
                    </button>
                    <button
                      type="button"
                      onClick={() => removeRecentEmail(item)}
                      className="p-0.5 hover:text-red-300"
                      aria-label={`Remove ${item}`}
                    >
                      <X className="w-3 h-3" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          <div className="space-y-1">
            <label htmlFor="auth-password" className="text-xs text-[#9A9890]">
              ពាក្យសម្ងាត់
            </label>
            <div className="relative">
              <input
                id="auth-password"
                name="password"
                type={showPass ? 'text' : 'password'}
                autoComplete={mode === 'signin' ? 'current-password' : 'new-password'}
                required
                minLength={6}
                placeholder="យ៉ាងតិច 6 តួអក្សរ"
                value={password}
                onChange={(e) => setPassword(e.target.value)}
                className="w-full min-h-[44px] bg-[#090A0D] border border-white/10 rounded-lg pl-3.5 pr-10 text-sm text-[#F4F1EA] focus:outline-none focus:border-[#D4A24C]"
              />
              <button
                type="button"
                onClick={() => setShowPass((v) => !v)}
                className="absolute right-2.5 top-1/2 -translate-y-1/2 text-[#9A9890] hover:text-[#F4F1EA] p-1"
                aria-label="Toggle password"
              >
                {showPass ? <EyeOff className="w-4 h-4" /> : <Eye className="w-4 h-4" />}
              </button>
            </div>
          </div>

          <label className="flex items-center gap-2.5 pt-0.5 text-xs text-[#F4F1EA]/90 cursor-pointer select-none">
            <input
              type="checkbox"
              checked={rememberMe}
              onChange={(e) => setRememberMe(e.target.checked)}
              className="w-4 h-4 accent-[#D4A24C] rounded"
            />
            <span>ចងចាំការចូលគណនីរហូតដោយស្វ័យប្រវត្តិ (Remember me)</span>
          </label>

          <button
            type="submit"
            disabled={authBusy}
            className="w-full min-h-[46px] px-4 rounded-lg bg-[#D4A24C] hover:bg-[#E5B869] disabled:opacity-60 text-[#090A0D] font-semibold text-sm flex items-center justify-center gap-2 transition-colors"
          >
            {mode === 'signin' ? <LogIn className="w-4 h-4" /> : <UserPlus className="w-4 h-4" />}
            <span>
              {authBusy
                ? 'កំពុងដំណើរការ...'
                : mode === 'signin'
                ? 'ចូលដោយអ៊ីមែល'
                : 'បង្កើតគណនី (USER)'}
            </span>
          </button>
        </form>

        <div className="relative flex items-center py-1">
          <div className="flex-1 border-t border-white/10" />
          <span className="px-3 text-xs text-[#9A9890]">ឬ</span>
          <div className="flex-1 border-t border-white/10" />
        </div>

        <button
          type="button"
          disabled={authBusy}
          onClick={() => onGoogleLogin(rememberMe)}
          className="w-full min-h-[46px] px-4 rounded-lg bg-[#171A21] hover:bg-white/10 border border-white/10 disabled:opacity-60 text-[#F4F1EA] font-medium text-sm flex items-center justify-center gap-2 transition-colors"
        >
          <LogIn className="w-4 h-4 text-[#D4A24C]" />
          <span>បន្តជាមួយ Google</span>
        </button>
      </div>
    </div>
  );
}
