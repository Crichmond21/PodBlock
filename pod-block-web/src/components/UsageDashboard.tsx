import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getAdminUsage } from "../api/client";
import { AdminUsageResponse } from "../types";
import { formatLocalTime, formatRelativeDate } from "../utils/format";

type UsageSortKey =
  | "active"
  | "jobs_today"
  | "processed"
  | "plays"
  | "subs"
  | "flags"
  | "email";

function formatTotalTime(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0m";
  const totalMinutes = Math.round(seconds / 60);
  if (totalMinutes < 60) return `${totalMinutes}m`;
  const hrs = Math.floor(totalMinutes / 60);
  const mins = totalMinutes % 60;
  return mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`;
}

function formatCompactCount(count: number): string {
  if (!Number.isFinite(count) || count <= 0) return "0";
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(1)}M`;
  if (count >= 1_000) return `${(count / 1_000).toFixed(1)}k`;
  return String(count);
}

interface UsageDashboardProps {
  currentUserId: string;
  refreshToken: number;
  busyUserIds: Record<string, boolean>;
  onUserStatusAction: (
    userId: string,
    action: "approve" | "revoke"
  ) => Promise<void>;
}

export function UsageDashboard({
  currentUserId,
  refreshToken,
  busyUserIds,
  onUserStatusAction,
}: UsageDashboardProps) {
  const [usage, setUsage] = useState<AdminUsageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState("");
  const [sortBy, setSortBy] = useState<UsageSortKey>("active");

  const requestSeqRef = useRef(0);
  const abortRef = useRef<AbortController | null>(null);
  const mountedRef = useRef(true);

  const loadUsage = useCallback(async () => {
    abortRef.current?.abort();
    const controller = new AbortController();
    abortRef.current = controller;
    const seq = ++requestSeqRef.current;

    setLoading(true);
    setError(null);

    try {
      const data = await getAdminUsage(controller.signal);
      if (mountedRef.current && seq === requestSeqRef.current) {
        setUsage(data);
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === "AbortError") {
        return;
      }
      if (mountedRef.current && seq === requestSeqRef.current) {
        setError(
          err instanceof Error ? err.message : "Failed to load usage metrics."
        );
      }
    } finally {
      if (mountedRef.current && seq === requestSeqRef.current) {
        setLoading(false);
      }
    }
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    void loadUsage();
    return () => {
      mountedRef.current = false;
      abortRef.current?.abort();
    };
  }, [loadUsage, refreshToken]);

  const filteredUsers = useMemo(() => {
    if (!usage) return [];
    const query = filter.trim().toLowerCase();
    const list = query
      ? usage.users.filter((u) => u.email.toLowerCase().includes(query))
      : [...usage.users];

    list.sort((a, b) => {
      if (sortBy === "jobs_today") {
        if (b.jobs_today !== a.jobs_today) return b.jobs_today - a.jobs_today;
      } else if (sortBy === "processed") {
        if (b.episodes_processed_count !== a.episodes_processed_count) {
          return b.episodes_processed_count - a.episodes_processed_count;
        }
      } else if (sortBy === "plays") {
        if (b.audio_plays_count !== a.audio_plays_count) {
          return b.audio_plays_count - a.audio_plays_count;
        }
      } else if (sortBy === "subs") {
        if (b.subscription_count !== a.subscription_count) {
          return b.subscription_count - a.subscription_count;
        }
      } else if (sortBy === "flags") {
        if (b.flags_submitted_count !== a.flags_submitted_count) {
          return b.flags_submitted_count - a.flags_submitted_count;
        }
      } else if (sortBy === "email") {
        return a.email.localeCompare(b.email);
      } else {
        const aMs = a.last_active_at ? Date.parse(a.last_active_at) : -Infinity;
        const bMs = b.last_active_at ? Date.parse(b.last_active_at) : -Infinity;
        if (bMs !== aMs) return bMs - aMs;
      }
      return a.email.localeCompare(b.email);
    });
    return list;
  }, [usage, filter, sortBy]);

  const totalTokens = usage
    ? usage.summary.total_llm_input_tokens + usage.summary.total_llm_output_tokens
    : 0;

  const staleCount = usage?.summary.total_episodes_stale ?? 0;
  const completed24h = usage?.summary.episodes_completed_24h;
  const failed24h = usage?.summary.episodes_failed_24h ?? 0;
  const quotaResetLabel = usage?.quota_resets_at
    ? formatLocalTime(usage.quota_resets_at)
    : "";

  const sortIndicator = (key: UsageSortKey) =>
    sortBy === key ? " ↓" : "";

  return (
    <section className="card stack">
      <div className="section-header">
        <div>
          <h2 className="section-title">
            Usage &amp; Users{usage ? ` (${usage.summary.total_users})` : ""}
          </h2>
          {usage && (
            <div className="muted meta-stat">
              Updated {formatLocalTime(usage.generated_at) || formatRelativeDate(usage.generated_at)}
            </div>
          )}
        </div>
        <button
          type="button"
          className="btn btn-secondary btn-sm"
          disabled={loading}
          onClick={() => void loadUsage()}
        >
          {loading ? "Refreshing..." : "Refresh"}
        </button>
      </div>

      {error && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}

      {loading && !usage ? (
        <p className="muted">Loading usage metrics...</p>
      ) : usage ? (
        <>
          <div className="usage-kpi-grid">
            <div className="usage-kpi-card">
              <div className="usage-kpi-label">Active Users (24h)</div>
              <div className="usage-kpi-value">
                {usage.summary.active_last_24h}
                <span className="muted-inline">
                  {" "}
                  / {usage.summary.approved_users}
                </span>
              </div>
              <div className="muted meta-stat">
                {usage.summary.active_last_7d} in 7d ·{" "}
                {usage.summary.revoked_users} revoked
              </div>
            </div>

            <div className="usage-kpi-card">
              <div className="usage-kpi-label">Jobs Today (UTC)</div>
              <div className="usage-kpi-value">{usage.summary.jobs_today}</div>
              <div className="muted meta-stat">
                {usage.summary.total_episodes_in_progress} running
                {staleCount > 0 ? ` · ${staleCount} stale` : ""} · cap{" "}
                {usage.daily_job_limit}/user
                {quotaResetLabel ? ` · resets ${quotaResetLabel}` : ""}
              </div>
            </div>

            <div className="usage-kpi-card">
              <div className="usage-kpi-label">Episodes (All-time)</div>
              <div className="usage-kpi-value">
                {usage.summary.total_episodes_completed}
                <span className="muted-inline">
                  {" "}
                  / {usage.summary.total_episodes_processed}
                </span>
              </div>
              <div className="muted meta-stat">
                {completed24h !== undefined ? `${completed24h} done (24h) · ` : ""}
                {usage.summary.total_episodes_failed} failed
                {failed24h > 0 ? ` (${failed24h} in 24h)` : ""} ·{" "}
                {usage.summary.total_subscriptions} subs
              </div>
            </div>

            <div className="usage-kpi-card">
              <div className="usage-kpi-label">Ads Cut (All-time)</div>
              <div className="usage-kpi-value">
                {formatTotalTime(usage.summary.total_ads_removed_seconds)}
              </div>
              <div className="muted meta-stat">
                {totalTokens > 0
                  ? `${formatCompactCount(totalTokens)} LLM tokens · `
                  : ""}
                {usage.summary.total_open_flags} open flags
              </div>
            </div>
          </div>

          <div className="usage-controls">
            <input
              type="search"
              placeholder="Filter users by email..."
              value={filter}
              onChange={(e) => setFilter(e.target.value)}
              aria-label="Filter users by email"
            />
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as UsageSortKey)}
              aria-label="Sort users"
            >
              <option value="active">Sort: Recently active</option>
              <option value="jobs_today">Sort: Jobs today (UTC)</option>
              <option value="processed">Sort: Processed</option>
              <option value="plays">Sort: Stream loads</option>
              <option value="subs">Sort: Subscriptions</option>
              <option value="flags">Sort: Flags</option>
              <option value="email">Sort: Email</option>
            </select>
          </div>

          {filteredUsers.length === 0 ? (
            <p className="muted">No matching users.</p>
          ) : (
            <div className="usage-table" role="table" aria-label="User usage and access">
              <div className="usage-table-head" role="row">
                <button
                  type="button"
                  className="usage-col-btn usage-col-left"
                  onClick={() =>
                    setSortBy(sortBy === "email" ? "active" : "email")
                  }
                >
                  User{sortBy === "email" ? " ↑" : sortBy === "active" ? " (active ↓)" : ""}
                </button>
                <button
                  type="button"
                  className="usage-col-btn usage-col-right"
                  title="UTC daily processing quota used"
                  onClick={() => setSortBy("jobs_today")}
                >
                  Today{sortIndicator("jobs_today")}
                </button>
                <button
                  type="button"
                  className="usage-col-btn usage-col-right"
                  title="Total episodes processed"
                  onClick={() => setSortBy("processed")}
                >
                  Proc{sortIndicator("processed")}
                </button>
                <button
                  type="button"
                  className="usage-col-btn usage-col-right"
                  title="Presigned audio stream URL loads"
                  onClick={() => setSortBy("plays")}
                >
                  Plays{sortIndicator("plays")}
                </button>
                <button
                  type="button"
                  className="usage-col-btn usage-col-right"
                  title="Podcast subscriptions"
                  onClick={() => setSortBy("subs")}
                >
                  Subs{sortIndicator("subs")}
                </button>
                <button
                  type="button"
                  className="usage-col-btn usage-col-right"
                  title="Open ad flags submitted"
                  onClick={() => setSortBy("flags")}
                >
                  Flags{sortIndicator("flags")}
                </button>
                <span className="usage-col-label usage-col-right">Access</span>
              </div>

              {filteredUsers.map((u) => {
                const isSelf = u.user_id === currentUserId;
                const isBusy = Boolean(busyUserIds[u.user_id]);
                const pct =
                  u.daily_job_limit > 0
                    ? Math.min(100, (u.jobs_today / u.daily_job_limit) * 100)
                    : 0;
                const quotaTone =
                  pct >= 100
                    ? "usage-quota-fill-danger"
                    : pct >= 75
                      ? "usage-quota-fill-warn"
                      : "";
                const activeLabel = u.last_active_at
                  ? formatRelativeDate(u.last_active_at)
                  : "Never";

                return (
                  <div
                    key={u.user_id}
                    className={`usage-table-row ${
                      u.status === "revoked" ? "usage-table-row-revoked" : ""
                    }`}
                    role="row"
                  >
                    <div className="usage-cell-user" role="cell">
                      <div className="usage-user-line">
                        <span className="usage-user-email" title={u.email}>
                          {u.email}
                        </span>
                        {u.role === "admin" && (
                          <span className="badge badge-neutral badge-xs">
                            admin
                          </span>
                        )}
                        {u.status !== "approved" && (
                          <span className="badge badge-error badge-xs">
                            {u.status}
                          </span>
                        )}
                      </div>
                      <div className="muted usage-user-sub">
                        {u.last_active_at ? `Active ${activeLabel}` : "No activity yet"}
                      </div>
                    </div>

                    <div
                      className="usage-cell-quota"
                      role="cell"
                      title={`UTC daily quota: ${u.jobs_today} of ${u.daily_job_limit}`}
                    >
                      <span className="usage-num">
                        <strong>{u.jobs_today}</strong>/{u.daily_job_limit}
                      </span>
                      <div
                        className="usage-quota-bar usage-quota-bar-sm"
                        aria-label={`Daily quota ${u.jobs_today} of ${u.daily_job_limit}`}
                      >
                        <div
                          className={`usage-quota-fill ${quotaTone}`}
                          style={{ width: `${pct}%` }}
                        />
                      </div>
                    </div>

                    <div className="usage-cell-num" role="cell" title="Episodes processed">
                      <span className="usage-num">{u.episodes_processed_count}</span>
                    </div>

                    <div
                      className="usage-cell-num"
                      role="cell"
                      title="Audio stream loads"
                    >
                      <span className="usage-num">{u.audio_plays_count}</span>
                    </div>

                    <div className="usage-cell-num" role="cell" title="Subscriptions">
                      <span className="usage-num">{u.subscription_count}</span>
                    </div>

                    <div className="usage-cell-num" role="cell" title="Open ad flags">
                      <span
                        className={`usage-num ${
                          u.flags_submitted_count === 0 ? "muted" : ""
                        }`}
                      >
                        {u.flags_submitted_count}
                      </span>
                    </div>

                    <div className="usage-cell-mobile-stats" aria-hidden="true">
                      <span>
                        Today <strong>{u.jobs_today}/{u.daily_job_limit}</strong>
                      </span>
                      <span>·</span>
                      <span>{u.episodes_processed_count} proc</span>
                      <span>·</span>
                      <span>{u.audio_plays_count} plays</span>
                      <span>·</span>
                      <span>{u.subscription_count} subs</span>
                      {u.flags_submitted_count > 0 && (
                        <>
                          <span>·</span>
                          <span>{u.flags_submitted_count} flags</span>
                        </>
                      )}
                    </div>

                    <div className="usage-cell-action" role="cell">
                      {u.status !== "approved" ? (
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          disabled={isBusy}
                          onClick={() =>
                            void onUserStatusAction(u.user_id, "approve")
                          }
                        >
                          {isBusy ? "..." : "Approve"}
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-secondary btn-xs"
                          disabled={isBusy || isSelf}
                          title={
                            isSelf
                              ? "Cannot revoke your own account"
                              : "Revoke access"
                          }
                          onClick={() =>
                            void onUserStatusAction(u.user_id, "revoke")
                          }
                        >
                          {isBusy ? "..." : "Revoke"}
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          )}
        </>
      ) : (
        <p className="muted">Usage metrics unavailable.</p>
      )}
    </section>
  );
}
