export type UserRole = "admin" | "user";
export type UserStatus = "approved" | "revoked";

export interface MeResponse {
  user_id: string;
  email: string;
  role: UserRole;
  status: UserStatus;
}

export interface AdminUser {
  user_id: string;
  email: string;
  role: UserRole;
  status: UserStatus;
  invited_by?: string;
  created_at: string;
  updated_at: string;
}

export type SavedPodcastSource = "podcastindex" | "itunes" | "rss";

export interface SavedPodcast {
  user_id: string;
  podcast_id: string;
  title: string;
  author?: string;
  description?: string;
  image_url: string;
  rss_url: string;
  source: SavedPodcastSource;
  saved_at: string;
}

export type EpisodeTransactionStatus =
  | "NotStarted"
  | "Pending"
  | "Processing"
  | "Transcribing"
  | "Succeess"
  | "ExtractingAds"
  | "AdsExtracted"
  | "RemovingAds"
  | "Completed"
  | "Error"
  | "Cancelled";

export const IN_PROGRESS_STATUSES = new Set<EpisodeTransactionStatus>([
  "Pending",
  "Processing",
  "Transcribing",
  "Succeess",
  "ExtractingAds",
  "AdsExtracted",
  "RemovingAds",
]);

export interface EpisodeSummary {
  episode_id: string;
  raw_guid: string;
  podcast_id: string;
  title: string;
  description: string;
  date_published: string;
  status: EpisodeTransactionStatus;
  chunk_count: number | null;
  completed_chunks: number;
  clean_audio_duration_seconds: number | null;
  ads_removed_seconds: number | null;
  ad_count: number | null;
  updated_at: string | null;
  error_message: string | null;
}

export interface RssFeedEpisode {
  raw_guid: string;
  title: string;
  description: string;
  date_published: string;
  mp3_rss_link: string;
  duration_seconds?: number | null;
}

export interface PodcastFeedPreview {
  podcast_id?: string;
  title: string;
  author?: string;
  description?: string;
  image_url: string;
  rss_url: string;
  source?: SavedPodcastSource;
  episodes: RssFeedEpisode[];
}

export interface PodcastSearchResult {
  podcast_id: string;
  title: string;
  author?: string;
  description?: string;
  image_url: string;
  rss_url: string;
  source: SavedPodcastSource;
}

export interface FeedEpisodeItem {
  episode_id: string;
  raw_guid: string;
  podcast_id: string;
  podcast_title: string;
  podcast_image_url: string;
  title: string;
  description: string;
  date_published: string;
  mp3_rss_link: string;
  record: EpisodeSummary | null;
}

export type AudioVariant = "clean" | "original";

export interface AdInterval {
  startSeconds: number;
  endSeconds: number;
  confidence: "high" | "medium" | "low";
  adType:
    | "host_read"
    | "dynamic_insertion"
    | "promo"
    | "sponsor_mention"
    | "unknown";
  sponsor?: string;
  reason: string;
}

export type AdFlagIssueType =
  | "missed_ad"
  | "false_positive"
  | "bad_boundaries"
  | "other";

export interface AdFlag {
  flag_id: string;
  user_id: string;
  user_email?: string;
  interval_index?: number;
  start_seconds?: number;
  end_seconds?: number;
  sponsor?: string;
  issue_type: AdFlagIssueType;
  note: string;
  created_at: string;
}

export interface FlaggedEpisodeSummary {
  episode_id: string;
  podcast_id: string;
  podcast_title: string;
  title: string;
  ad_extraction_model: string | null;
  latest_flagged_at: string;
  flags: AdFlag[];
}

export interface EpisodeDetail extends EpisodeSummary {
  mp3_rss_link: string;
  ad_intervals: AdInterval[] | null;
  ad_extraction_model: string | null;
  ad_flags?: AdFlag[];
  original_audio_available: boolean;
}

export interface EpisodeAudioResponse {
  url: string;
  expires_in: number;
  duration_seconds: number | null;
  ads_removed_seconds: number | null;
  variant?: AudioVariant;
}

export interface PlayerTrack {
  episode_id: string;
  podcast_id: string;
  podcast_title: string;
  podcast_image_url: string;
  title: string;
  duration_seconds: number | null;
  variant: AudioVariant;
  mp3_rss_link?: string;
  has_clean_audio?: boolean;
}
