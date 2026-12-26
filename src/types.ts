export type MediaType = "movie" | "tv" | "anime" | "documentary" | "niche" | "unknown";

export type ResourceSourceType = "pan115" | "baidu" | "magnet" | "ed2k" | "quark" | "other";

export type RiskLevel = "low" | "medium" | "high";

export interface MediaIntent {
  rawQuery: string;
  cleanedTitle: string;
  mediaType: MediaType;
  year?: number;
  season?: number;
  episode?: number;
  preferredResolution?: "4K" | "1080p" | "720p" | "REMUX" | "HDR";
  preferredSubtitle?: "zh-CN" | "zh-TW" | "bilingual" | "raw";
  includeNiche?: boolean;
}

export interface MediaMetadata {
  provider: "tmdb" | "bangumi" | "niche" | "fallback";
  externalId: string;
  imdbId?: string;
  mediaType: MediaType;
  title: string;
  originalTitle: string;
  aliases: string[];
  year?: number;
  overview: string;
  posterUrl?: string;
  rating?: number;
  episodeCount?: number;
  attribution?: string;
  requiresManualConfirmation?: boolean;
}

export interface SearchQueryOptions {
  query: string;
  mediaType?: MediaType;
  year?: number;
  season?: number;
  preferredResolution?: MediaIntent["preferredResolution"];
  sourceFilter?: ResourceSourceType[];
  maxResults?: number;
  allowNiche?: boolean;
}

export interface RawProviderItem {
  provider: string;
  title: string;
  url: string;
  extractCode?: string;
  sourceType?: ResourceSourceType;
  sizeBytes?: number;
  sizeLabel?: string;
  fileCount?: number;
  fileNames?: string[];
  updatedAt?: string;
  channel?: string;
}

export interface ResourceCandidate {
  id: string;
  index: number;
  title: string;
  url: string;
  extractCode?: string;
  sourceType: ResourceSourceType;
  provider: string;
  sizeBytes?: number;
  sizeLabel: string;
  fileCount?: number;
  resolutionTags: string[];
  subtitleTags: string[];
  similarityScore: number;
  rankScore: number;
  riskLevel: RiskLevel;
  riskReasons: string[];
  requiresManualConfirmation: boolean;
  recommendedChannel: "115" | "baidu" | "manual";
  updatedAt?: string;
}

export interface SearchAggregationResult {
  intent: MediaIntent;
  metadata: MediaMetadata | null;
  metadataWarnings: string[];
  candidates: ResourceCandidate[];
  totalRawCount: number;
  filteredOutCount: number;
  providerErrors: Array<{ provider: string; message: string }>;
  usedDemoMode: boolean;
}

export type Pan115QrLoginMode = "cookie" | "openapi";

export type Pan115QrLoginApp = "alipaymini" | "wechatmini" | "tv" | "qandroid" | "web";

export type Pan115QrRemoteAccess = "local" | "tunnel";

export type Pan115QrSessionStatus =
  | "idle"
  | "waiting"
  | "scanned"
  | "authorized"
  | "expired"
  | "canceled"
  | "error";

export interface Pan115QrStatusSnapshot {
  active: boolean;
  mode: Pan115QrLoginMode;
  app: Pan115QrLoginApp;
  remoteAccess: Pan115QrRemoteAccess;
  status: Pan115QrSessionStatus;
  loginUrl?: string;
  localLoginUrl?: string;
  publicLoginUrl?: string;
  browserOpened?: boolean;
  accountLabel?: string;
  savedKeys: string[];
  expiresAt?: string;
  message: string;
}

export interface Pan115OfflineRequest {
  urls: string[];
  targetCid?: string;
  confirmedManualReview?: boolean;
}

export interface Pan115OfflineResult {
  ok: boolean;
  channel: "115";
  authMode?: "openapi" | "cookie";
  targetCid: string;
  submittedCount: number;
  taskIds: string[];
  errorCode?: string;
  message: string;
  reauthGuidance?: string;
  tokenPolicyNotice: string;
}

export interface Pan115ShareSaveRequest {
  shareUrl: string;
  extractCode?: string;
  targetCid?: string;
}

export interface Pan115ShareSaveResult {
  ok: boolean;
  channel: "115";
  shareCode: string;
  targetCid: string;
  shareTitle?: string;
  receivedCount: number;
  itemNames: string[];
  errorCode?: string;
  message: string;
  reauthGuidance?: string;
}

export interface Pan115OfflineTaskItem {
  infoHash: string;
  name: string;
  sizeBytes?: number;
  status: number;
  statusLabel: string;
  percentDone: number;
  fileId?: string;
}

export interface Pan115OfflineTaskListResult {
  ok: boolean;
  channel: "115";
  authMode?: "openapi" | "cookie";
  tasks: Pan115OfflineTaskItem[];
  totalCount: number;
  errorCode?: string;
  message: string;
  reauthGuidance?: string;
}

export interface BaiduTransferFileItem {
  fsId: string;
  filename: string;
  sizeBytes?: number;
}

export interface BaiduTransferRequest {
  shareUrl: string;
  extractCode?: string;
  targetPath?: string;
  files?: BaiduTransferFileItem[];
  isVip?: boolean;
}

export interface BaiduTransferBatchPlan {
  batchIndex: number;
  totalBatches: number;
  fsIds: string[];
  count: number;
}

export interface BaiduTransferResult {
  ok: boolean;
  degraded: boolean;
  channel: "baidu";
  targetPath: string;
  batchesExecuted: number;
  totalFilesTransferred: number;
  batchPlan: BaiduTransferBatchPlan[];
  warnings: string[];
  message: string;
  fallbackCard?: {
    shareUrl: string;
    extractCode?: string;
    copyText: string;
    reason: string;
  };
}
