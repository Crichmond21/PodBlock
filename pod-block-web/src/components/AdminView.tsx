import { FormEvent, useEffect, useState } from "react";
import {
  approveAdminUser,
  inviteAdminUser,
  listAdminFlags,
  listAdminUsers,
  resolveAdminFlag,
  revokeAdminUser,
} from "../api/client";
import {
  AdminUser,
  FlaggedEpisodeSummary,
  MeResponse,
  UserRole,
} from "../types";
import { formatDuration, formatRelativeDate } from "../utils/format";
import { UsageDashboard } from "./UsageDashboard";

interface AdminViewProps {
  me: MeResponse;
}

export function AdminView({ me }: AdminViewProps) {
  const [users, setUsers] = useState<AdminUser[]>([]);
  const [flaggedEpisodes, setFlaggedEpisodes] = useState<FlaggedEpisodeSummary[]>(
    []
  );
  const [loading, setLoading] = useState(true);
  const [loadingFlags, setLoadingFlags] = useState(true);
  const [usageRefreshToken, setUsageRefreshToken] = useState(0);
  const [busyFlagIds, setBusyFlagIds] = useState<Record<string, boolean>>({});
  const [email, setEmail] = useState("");
  const [role, setRole] = useState<UserRole>("user");
  const [inviting, setInviting] = useState(false);
  const [busyUserIds, setBusyUserIds] = useState<Record<string, boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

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
    return () => {
      active = false;
    };
  }, []);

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
      setUsageRefreshToken((n) => n + 1);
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
      setUsageRefreshToken((n) => n + 1);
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
      setUsageRefreshToken((n) => n + 1);
    } catch (err) {
      setError(
        err instanceof Error ? err.message : "Failed to resolve ad flag."
      );
    } finally {
      setBusyFlagIds((prev) => ({ ...prev, [flagId]: false }));
    }
  }

  return (
    <div className="stack">
      {error && (
        <div className="banner banner-error" role="alert">
          {error}
        </div>
      )}
      {notice && <div className="banner banner-info">{notice}</div>}

      <UsageDashboard refreshToken={usageRefreshToken} />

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
