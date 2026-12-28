import type {
  Pan115FolderEnsureResult,
  Pan115SeasonPackItemInput,
  Pan115SeasonPackItemResult,
  Pan115SeasonPackSaveRequest,
  Pan115SeasonPackSaveResult
} from "./adapters/pan115.js";
import type { ParsedSeriesInfo, SeasonPackGroup } from "./search/series.js";

export type {
  Pan115FolderEnsureResult,
  Pan115SeasonPackItemInput,
  Pan115SeasonPackItemResult,
  Pan115SeasonPackSaveRequest,
  Pan115SeasonPackSaveResult,
  ParsedSeriesInfo,
  SeasonPackGroup
};

export type MediaType = "movie" | "tv" | "anime" | "documentary" | "niche" | "unknown";

export type ResourceSourceType = "pan115" | "baidu" | "magnet" | "ed2k" | "quark" | "other";

export type RiskLevel = "low" | "medium" | "high";

export type SeriesFolderKind = "season" | "specials" | "bundle";

export type SeasonConfidence = "explicit" | "inferred_default" | "ambiguous";

export interface MediaIntent {
  rawQuery: string;
  cleanedTitle: string;
  mediaType: MediaType;
  year?: number;
  season?: number;
  seasonFrom?: number;
  seasonTo?: number;
  episode?: number;
  episodeFrom?: number;
  episodeTo?: number;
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
  canonicalTitle?: string;
  aliases?: string[];
  mediaType?: MediaType;
  year?: number;
  season?: number;
  seasonFrom?: number;
  seasonTo?: number;
  episodeFrom?: number;
  episodeTo?: number;
  searchKeywords?: string[];
  preferredResolution?: MediaIntent["preferredResolution"];
  sourceFilter?: ResourceSourceType[];
  maxResults?: number;
  allowNiche?: boolean;
  forceRefresh?: boolean;
}

export interface ProviderRecallStat {
  provider: string;
  rawCount: number;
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
  seeders?: number;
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
  fileNames?: string[];
  fileListTruncated?: boolean;
  seeders?: number;
  resolutionTags: string[];
  subtitleTags: string[];
  similarityScore: number;
  rankScore: number;
  riskLevel: RiskLevel;
  riskReasons: string[];
  requiresManualConfirmation: boolean;
  recommendedChannel: "115" | "baidu" | "manual";
  inferredSeasons?: number[];
  seasonConfidence?: SeasonConfidence;
  updatedAt?: string;
}

export interface RememberedFolderSummary {
  seasonNumber: number;
  folderKind: SeriesFolderKind;
  targetCid: string;
  folderPath: string;
  relativeFolderPath?: string;
  transferredEpisodes: number[];
}

export interface SearchAggregationResult {
  intent: MediaIntent;
  metadata: MediaMetadata | null;
  metadataWarnings: string[];
  searchedKeywords?: string[];
  rememberedFolders?: RememberedFolderSummary[];
  candidates: ResourceCandidate[];
  seasonGroups: SeasonPackGroup[];
  totalRawCount: number;
  filteredOutCount: number;
  providerStats?: ProviderRecallStat[];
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
  episodeFrom?: number;
  episodeTo?: number;
}

export interface Pan115ShareSaveResult {
  ok: boolean;
  channel: "115";
  shareCode: string;
  targetCid: string;
  shareTitle?: string;
  receivedCount: number;
  skippedCount?: number;
  filteredByEpisodeRange?: boolean;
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
