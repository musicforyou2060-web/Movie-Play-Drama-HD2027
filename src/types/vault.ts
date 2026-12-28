export type UserRole = 'ADMIN' | 'USER';
export type KeyStatus = 'UNUSED' | 'ACTIVE' | 'SUSPENDED' | 'EXPIRED' | 'REVOKED';
export type PaymentStatus = 'PENDING' | 'APPROVED' | 'REJECTED';
export type PaymentType = 'PLAN' | 'TOPUP';
export type WalletTxKind = 'TOPUP' | 'PLAN_BUY' | 'KEY_REDEEM' | 'ADMIN_ADJUST';
export type MembershipStatus = 'NONE' | 'ACTIVE' | 'EXPIRED' | 'SUSPENDED';

export type DeviceBindingState =
  | 'CHECKING'
  | 'BOUND_THIS_DEVICE'
  | 'BLOCKED_OTHER_DEVICE'
  | 'BYPASS_ADMIN';

export type UserTab = 'home' | 'player' | 'wallet' | 'redeem' | 'invite' | 'timer';
export type AdminTab =
  | 'dashboard'
  | 'folders'
  | 'pricing'
  | 'payments'
  | 'keys'
  | 'users'
  | 'settings';

export interface DramaEpisode {
  id: string;
  title: string;
  episodeNumber: number;
  driveFileUrl: string;
  driveFileId: string;
  durationLabel?: string;
}

export interface DramaFolder {
  id: string;
  title: string;
  khmerTitle: string;
  englishTitle: string;
  genre: string;
  synopsis: string;
  thumbnailUrl: string;
  driveUrl: string;
  driveFolderId: string;
  driveViewMode: 'grid' | 'list';
  featured: boolean;
  published: boolean;
  orderIndex: number;
  views: number;
  episodes: DramaEpisode[];
  createdAt: number;
  updatedAt: number;
}

export interface PricingPlan {
  id: string;
  name: string;
  priceUsd: number;
  durationDays: number;
  description: string;
  active: boolean;
  popular?: boolean;
}

export interface UserProfile {
  uid: string;
  email: string;
  displayName: string;
  role: UserRole;
  walletBalance: number;
  expiresAt: number;
  banned: boolean;
  inviteCode: string;
  referredBy: string;
  createdAt: number;
  lastSeenAt: number;
  // Account-based membership fields (backwards compatible)
  membershipPlanId?: string;
  membershipPlanName?: string;
  membershipStartAt?: number;
  membershipStatus?: MembershipStatus;
  // One-device binding summary fields (authoritative lock lives in deviceSessions/{uid})
  boundDeviceHash?: string;
  boundDeviceLabel?: string;
  boundAt?: number;
  sessionVersion?: number;
}

export interface DeviceSession {
  uid: string;
  deviceTokenHash: string;
  deviceLabel: string;
  boundAt: number;
  lastSeenAt: number;
  sessionVersion: number;
}

export interface PurchaseRequestRecord {
  requestId: string;
  uid: string;
  planId: string;
  planName: string;
  amountUsd: number;
  durationDays: number;
  previousExpiresAt: number;
  newExpiresAt: number;
  nonceSig: string;
  createdAt: number;
}

export interface PaymentSubmission {
  id: string;
  uid: string;
  userEmail: string;
  type: PaymentType;
  planId: string;
  planName: string;
  durationDays: number;
  amountUsd: number;
  txRef: string;
  receiptDataUrl: string;
  status: PaymentStatus;
  generatedKey: string;
  createdAt: number;
  processedAt: number;
}

export interface LicenseKey {
  keyCode: string;
  durationDays: number;
  planId: string;
  planName: string;
  status: KeyStatus;
  issuedToUid: string;
  issuedToEmail: string;
  redeemedByUid: string;
  redeemedByEmail: string;
  createdAt: number;
  redeemedAt: number;
  expiresAt: number;
  // One-key, one-device additive security fields (backward compatible)
  boundDeviceHash?: string;
  boundDeviceLabel?: string;
  boundAt?: number;
  lastActivityAt?: number;
  lastDeviceChangeAt?: number;
  deviceChangeCount?: number;
  sessionVersion?: number;
  suspendedAt?: number;
  suspendedReason?: string;
  migratedAutoBound?: boolean;
}

export interface KeyDeviceOtpChallenge {
  id: string;
  uid: string;
  keyCode: string;
  targetDeviceHash: string;
  targetDeviceLabel: string;
  otpSalt?: string;
  otpHash: string;
  attempts: number;
  maxAttempts: number;
  expiresAt: number;
  consumed: boolean;
  createdAt: number;
}

export interface WalletTransaction {
  id: string;
  uid: string;
  userEmail: string;
  kind: WalletTxKind;
  amountUsd: number;
  note: string;
  createdAt: number;
}

export interface ActivityLog {
  id: string;
  actorEmail: string;
  action: string;
  category: 'folder' | 'payment' | 'key' | 'user' | 'settings' | 'device';
  createdAt: number;
}

export interface AppSettings {
  appName: string;
  logoUrl: string;
  logoText: string;
  announcement: string;
  maintenanceMode: boolean;
  maintenanceMessage: string;
  khqrImageUrl: string;
  khqrAccountName: string;
  khqrBankName: string;
  khqrAccountNumber: string;
  defaultLanguage: 'km' | 'en';
  defaultTheme: 'dark' | 'light';
  updatedAt: number;
}

export interface VaultState {
  settings: AppSettings;
  folders: DramaFolder[];
  plans: PricingPlan[];
  users: UserProfile[];
  payments: PaymentSubmission[];
  keys: LicenseKey[];
  transactions: WalletTransaction[];
  logs: ActivityLog[];
  deviceSessions: Record<string, DeviceSession>;
}
