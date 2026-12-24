import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getAdminUsage } from "../api/client";
import { AdminUsageResponse } from "../types";
import { formatRelativeDate } from "../utils/format";

type UsageSortKey = "active" | "jobs_today" | "processed" | "plays" | "email";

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
  refreshToken: number;
}

export function UsageDashboard({ refreshToken }: UsageDashboardProps) {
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

  return (
    <section className="card stack">
      <div className="section-header">
        <div>
          <h2 className="section-title">User Usage Dashboard</h2>
          {usage && (
            <div className="muted meta-stat">
              Updated {formatRelativeDate(usage.generated_at)}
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
              <div className="usage-kpi-label">Jobs Today</div>
              <div className="usage-kpi-value">{usage.summary.jobs_today}</div>
              <div className="muted meta-stat">
                Cap {usage.daily_job_limit}/user ·{" "}
                {usage.summary.total_episodes_in_progress} running
              </div>
            </div>

            <div className="usage-kpi-card">
              <div className="usage-kpi-label">Episodes Ready</div>
              <div className="usage-kpi-value">
                {usage.summary.total_episodes_completed}
                <span className="muted-inline">
                  {" "}
                  / {usage.summary.total_episodes_processed}
                </span>
              </div>
              <div className="muted meta-stat">
                {usage.summary.total_episodes_failed} failed ·{" "}
                {usage.summary.total_subscriptions} subs
              </div>
            </div>

            <div className="usage-kpi-card">
              <div className="usage-kpi-label">Ads Cut</div>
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
              aria-label="Filter usage by email"
            />
            <select
              value={sortBy}
              onChange={(e) => setSortBy(e.target.value as UsageSortKey)}
              aria-label="Sort usage list"
            >
              <option value="active">Sort: Recently active</option>
              <option value="jobs_today">Sort: Jobs today</option>
              <option value="processed">Sort: Episodes processed</option>
              <option value="plays">Sort: Stream loads</option>
              <option value="email">Sort: Email</option>
            </select>
          </div>

          {filteredUsers.length === 0 ? (
            <p className="muted">No matching users.</p>
          ) : (
            <div className="list">
              {filteredUsers.map((u) => {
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
                return (
                  <div key={u.user_id} className="usage-user-card">
                    <div className="row-between">
                      <div className="sub-meta">
                        <div className="sub-title">{u.email}</div>
                        <div className="user-badges">
                          <span className="badge badge-neutral">{u.role}</span>
                          <span
                            className={`badge ${
                              u.status === "approved"
                                ? "badge-ready"
                                : "badge-error"
                            }`}
                          >
                            {u.status}
                          </span>
                          <span className="muted meta-stat">
                            {u.last_active_at
                              ? `Active ${formatRelativeDate(u.last_active_at)}`
                              : "No activity yet"}
                          </span>
                        </div>
                      </div>
                      <div className="usage-quota-summary">
                        <span className="meta-stat">
                          Today: <strong>{u.jobs_today}</strong> /{" "}
                          {u.daily_job_limit}
                        </span>
                        <div
                          className="usage-quota-bar"
                          aria-label={`Daily quota ${u.jobs_today} of ${u.daily_job_limit}`}
                        >
                          <div
                            className={`usage-quota-fill ${quotaTone}`}
                            style={{ width: `${pct}%` }}
                          />
                        </div>
                      </div>
                    </div>

                    <div className="usage-stats-row">
                      <div className="usage-stat-item">
                        <span className="muted">Subscriptions</span>
                        <strong>{u.subscription_count}</strong>
                      </div>
                      <div className="usage-stat-item">
                        <span className="muted">Processed</span>
                        <strong>{u.episodes_processed_count}</strong>
                      </div>
                      <div
                        className="usage-stat-item"
                        title="Presigned audio stream URL requests"
                      >
                        <span className="muted">Stream loads</span>
                        <strong>{u.audio_plays_count}</strong>
                      </div>
                      <div className="usage-stat-item">
                        <span className="muted">Flags</span>
                        <strong>{u.flags_submitted_count}</strong>
                      </div>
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
