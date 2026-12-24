import { FormEvent, useCallback, useEffect, useMemo, useState } from "react";
import {
  approveAdminUser,
  getAdminUsage,
  inviteAdminUser,
  listAdminFlags,
  listAdminUsers,
  resolveAdminFlag,
  revokeAdminUser,
} from "../api/client";
import {
  AdminUsageResponse,
  AdminUser,
  FlaggedEpisodeSummary,
  MeResponse,
  UserRole,
} from "../types";
import { formatDuration, formatRelativeDate } from "../utils/format";

interface AdminViewProps {
  me: MeResponse;
}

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

export function AdminView({ me }: AdminViewProps) {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [flaggedEpisodes, setFlaggedEpisodes] = useState<FlaggedEpisodeSummary[]>(
    []
  );
  const [usage, setUsage] = useState<AdminUsageResponse | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadingFlags, setLoadingFlags] = useState(true);
  const [loadingUsage, setLoadingUsage] = useState(true);
  const [usageFilter, setUsageFilter] = useState("");
  const [usageSort, setUsageSort] = useState<UsageSortKey>("active");
  const [busyFlagIds, setBusyFlagIds] = useState<Record<string, boolean>>({});
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<UserRole>("user");
  const [inviting, setInviting] = useState(false);
  const [busyUserIds, setBusyUserIds] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const fetchUsage = useCallback(async () => {
    setLoadingUsage(true);
    try {
      const data = await getAdminUsage();
      setUsage(data);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to load usage metrics."
      );
    } finally {
      setLoadingUsage(false);
    }
  }, []);

  useEffect(() => {
    let active = true;
    (async () => {
      try {
        const items = await listAdminUsers();
        if (active) {
          setUsers(
            [...items].sort((a, b) => a.email.localeCompare(b.email))
          );
        }
      } catch (err) {
        if (active) {
          setError(
            err instanceof Error ? err.message : "Failed to load users."
          );
        }
      } finally {
        if (active) setLoading(false);
      }
    })();
    (async () => {
      try {
        const flagItems = await listAdminFlags();
        if (active) setFlaggedEpisodes(flagItems);
      } catch (err) {
        if (active) {
          setError(
            err instanceof Error ? err.message : "Failed to load ad flags."
          );
        }
      } finally {
        if (active) setLoadingFlags(false);
      }
    })();
    (async () => {
      try {
        const data = await getAdminUsage();
        if (active) setUsage(data);
      } catch (err) {
        if (active) {
          setError(
            err instanceof Error ? err.message : "Failed to load usage metrics."
          );
        }
      } finally {
        if (active) setLoadingUsage(false);
      }
    })();
    return () => {
      active = false;
    };
  }, []);

  const filteredUsageUsers = useMemo(() => {
    if (!usage) return [];
    const query = usageFilter.trim().toLowerCase();
    const list = query
      ? usage.users.filter((u) => u.email.toLowerCase().includes(query))
      : [...usage.users];

    list.sort((a, b) => {
      if (usageSort === "jobs_today") {
        if (b.jobs_today !== a.jobs_today) return b.jobs_today - a.jobs_today;
      } else if (usageSort === "processed") {
        if (b.episodes_processed_count !== a.episodes_processed_count) {
          return b.episodes_processed_count - a.episodes_processed_count;
        }
      } else if (usageSort === "plays") {
        if (b.audio_plays_count !== a.audio_plays_count) {
          return b.audio_plays_count - a.audio_plays_count;
        }
      } else if (usageSort === "email") {
        return a.email.localeCompare(b.email);
      } else {
        const aMs = a.last_active_at ? Date.parse(a.last_active_at) : -Infinity;
        const bMs = b.last_active_at ? Date.parse(b.last_active_at) : -Infinity;
        if (bMs !== aMs) return bMs - aMs;
      }
      return a.email.localeCompare(b.email);
    });
    return list;
  }, [usage, usageFilter, usageSort]);

  async function handleInvite(e: FormEvent) {
    e.preventDefault();
    const trimmed = email.trim().toLowerCase();
    if (!trimmed) return;

    setInviting(true);
    setError(null);
    setNotice(null);

    try {
      const { user, invite_email_sent, invite_email_error } =
        await inviteAdminUser(trimmed, role);
      setUsers((prev) => {
        const others = prev.filter((u) => u.user_id !== user.user_id);
        return [...others, user].sort((a, b) => a.email.localeCompare(b.email));
      });
      setEmail("");
      setRole("user");
      setNotice(
        invite_email_sent
          ? `Invited ${user.email} (${user.role}) and sent invite email.`
          : `Invited ${user.email} (${user.role}), but invite email was not sent${
              invite_email_error ? ` (${invite_email_error})` : ""
            }.`
      );
      void fetchUsage();
    } catch (err) {
      setError(err instanceof Error ? err.message : "Failed to invite user.");
    } finally {
      setInviting(false);
    }
  }

  async function handleStatusAction(
    userId: string,
    action: "approve" | "revoke"
  ) {
    setBusyUserIds((prev) => ({ ...prev, [userId]: true }));
    setError(null);
    setNotice(null);

    try {
      const updated =
        action === "approve"
          ? await approveAdminUser(userId)
          : await revokeAdminUser(userId);
      setUsers((prev) =>
        prev.map((u) => (u.user_id === userId ? updated : u))
      );
      void fetchUsage();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : `Failed to ${action} user.`
      );
    } finally {
      setBusyUserIds((prev) => ({ ...prev, [userId]: false }));
    }
  }

  async function handleResolveFlag(episodeId: string, flagId: string) {
    setBusyFlagIds((prev) => ({ ...prev, [flagId]: true }));
    setError(null);
    try {
      const remaining = await resolveAdminFlag(episodeId, flagId);
      setFlaggedEpisodes((prev) =>
        prev
          .map((ep) =>
            ep.episode_id === episodeId ? { ...ep, flags: remaining } : ep
          )
          .filter((ep) => ep.flags.length > 0)
      );
      void fetchUsage();
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to resolve ad flag."
      );
    } finally {
      setBusyFlagIds((prev) => ({ ...prev, [flagId]: false }));
    }
  }

  const totalTokens = usage
    ? usage.summary.total_llm_input_tokens + usage.summary.total_llm_output_tokens
    : 0;

  return (
    <div className="stack">
      {error && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}
      {notice && <div className="banner banner-info">{notice}</div>}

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
            disabled={loadingUsage}
            onClick={() => void fetchUsage()}
          >
            {loadingUsage ? "Refreshing..." : "Refresh"}
          </button>
        </div>

        {loadingUsage && !usage ? (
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
                value={usageFilter}
                onChange={(e) => setUsageFilter(e.target.value)}
                aria-label="Filter usage by email"
              />
              <select
                value={usageSort}
                onChange={(e) => setUsageSort(e.target.value as UsageSortKey)}
                aria-label="Sort usage list"
              >
                <option value="active">Sort: Recently active</option>
                <option value="jobs_today">Sort: Jobs today</option>
                <option value="processed">Sort: Episodes processed</option>
                <option value="plays">Sort: Audio plays</option>
                <option value="email">Sort: Email</option>
              </select>
            </div>

            {filteredUsageUsers.length === 0 ? (
              <p className="muted">No matching users.</p>
            ) : (
              <div className="list">
                {filteredUsageUsers.map((u) => {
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
                        <div className="usage-stat-item">
                          <span className="muted">Plays</span>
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

      <section className="card stack">
        <h2 className="section-title">Invite user</h2>
        <form onSubmit={handleInvite} className="invite-form">
          <input
            type="email"
            required
            placeholder="friend@example.com"
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            disabled={inviting}
            aria-label="User email"
          />
          <select
            value={role}
            onChange={(e) => setRole(e.target.value as UserRole)}
            disabled={inviting}
            aria-label="User role"
          >
            <option value="user">User</option>
            <option value="admin">Admin</option>
          </select>
          <button type="submit" className="btn btn-primary" disabled={inviting}>
            {inviting ? "Inviting..." : "Invite"}
          </button>
        </form>
      </section>

      <section className="card stack">
        <h2 className="section-title">
          Flagged Ad Reviews ({flaggedEpisodes.reduce((n, e) => n + e.flags.length, 0)})
        </h2>
        {loadingFlags ? (
          <p className="muted">Loading flagged sections...</p>
        ) : flaggedEpisodes.length === 0 ? (
          <p className="muted">No flagged ad sections right now.</p>
        ) : (
          <div className="list">
            {flaggedEpisodes.map((ep) => (
              <div key={ep.episode_id} className="ad-row">
                <div>
                  <div className="sub-title">{ep.title}</div>
                  <div className="muted sub-author">
                    {ep.podcast_title}
                    {ep.ad_extraction_model ? ` · ${ep.ad_extraction_model}` : ""}
                  </div>
                </div>
                {ep.flags.map((flag) => {
                  const isBusy = Boolean(busyFlagIds[flag.flag_id]);
                  const timeLabel =
                    flag.start_seconds !== undefined && flag.end_seconds !== undefined
                      ? `${formatDuration(flag.start_seconds)} – ${formatDuration(flag.end_seconds)}`
                      : flag.start_seconds !== undefined
                        ? `@ ${formatDuration(flag.start_seconds)}`
                        : null;
                  return (
                    <div key={flag.flag_id} className="flag-review-item">
                      <div className="row-between">
                        <div className="ad-tags">
                          <span className="badge badge-processing">
                            {flag.issue_type.replace("_", " ")}
                          </span>
                          {timeLabel && (
                            <span className="ad-time">{timeLabel}</span>
                          )}
                          {flag.sponsor && (
                            <span className="badge badge-neutral">
                              {flag.sponsor}
                            </span>
                          )}
                        </div>
                        <button
                          type="button"
                          className="btn btn-secondary btn-sm"
                          disabled={isBusy}
                          onClick={() =>
                            void handleResolveFlag(ep.episode_id, flag.flag_id)
                          }
                        >
                          {isBusy ? "..." : "Resolve"}
                        </button>
                      </div>
                      {flag.note && <p className="ad-reason">{flag.note}</p>}
                      <div className="muted meta-stat">
                        {flag.user_email ?? flag.user_id} ·{" "}
                        {formatRelativeDate(flag.created_at)}
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}
          </div>
        )}
      </section>

      <section className="card stack">
        <h2 className="section-title">Users ({users.length})</h2>
        {loading ? (
          <p className="muted">Loading users...</p>
        ) : users.length === 0 ? (
          <p className="muted">No user records found.</p>
        ) : (
          <div className="list">
            {users.map((user) => {
              const isSelf = user.user_id === me.user_id;
              const isBusy = Boolean(busyUserIds[user.user_id]);
              return (
                <div key={user.user_id} className="user-row">
                  <div className="sub-meta">
                    <div className="sub-title">{user.email}</div>
                    <div className="user-badges">
                      <span className="badge badge-neutral">{user.role}</span>
                      <span
                        className={`badge ${
                          user.status === "approved"
                            ? "badge-ready"
                            : "badge-error"
                        }`}
                      >
                        {user.status}
                      </span>
                    </div>
                  </div>
                  <div className="user-actions">
                    {user.status !== "approved" ? (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={isBusy}
                        onClick={() =>
                          void handleStatusAction(user.user_id, "approve")
                        }
                      >
                        {isBusy ? "..." : "Approve"}
                      </button>
                    ) : (
                      <button
                        type="button"
                        className="btn btn-secondary btn-sm"
                        disabled={isBusy || isSelf}
                        title={
                          isSelf
                            ? "Cannot revoke your own account"
                            : "Revoke access"
                        }
                        onClick={() =>
                          void handleStatusAction(user.user_id, "revoke")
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
      </section>
    </div>
  );
}
