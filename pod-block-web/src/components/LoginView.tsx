import { FormEvent, useState } from "react";
import {
  CognitoError,
  initiateEmailOtp,
  respondToEmailOtp,
} from "../api/cognito";

interface LoginViewProps {
  onAuthenticated: () => void;
}

export function LoginView({ onAuthenticated }: LoginViewProps) {
  const [step, setStep] = useState<"email" | "otp">("email");
  const [email, setEmail] = useState("");
  const [code, setCode] = useState("");
  const [session, setSession] = useState("");
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [info, setInfo] = useState<string | null>(null);

  async function handleEmailSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmed = email.trim().toLowerCase();
    if (!trimmed) return;

    setLoading(true);
    setError(null);
    setInfo(null);

    try {
      const res = await initiateEmailOtp(trimmed);
      if (res.challengeName === "AUTHENTICATED") {
        onAuthenticated();
        return;
      }
      setEmail(res.email);
      setSession(res.session);
      setStep("otp");
      setInfo(`We sent a one-time code to ${res.email}.`);
    } catch (err) {
      setError(
        err instanceof CognitoError
          ? err.message
          : "Unable to start sign-in. Check your email and try again."
      );
    } finally {
      setLoading(false);
    }
  }

  async function handleOtpSubmit(e: FormEvent) {
    e.preventDefault();
    const trimmedCode = code.trim();
    if (!trimmedCode || !session) return;

    setLoading(true);
    setError(null);

    try {
      await respondToEmailOtp(email, trimmedCode, session);
      onAuthenticated();
    } catch (err) {
      setError(
        err instanceof CognitoError
          ? err.message
          : "Invalid or expired code. Please try again."
      );
    } finally {
      setLoading(false);
    }
  }

  async function handleResend() {
    if (!email || loading) return;
    setLoading(true);
    setError(null);
    setInfo(null);
    try {
      const res = await initiateEmailOtp(email);
      if (res.challengeName === "AUTHENTICATED") {
        onAuthenticated();
        return;
      }
      setSession(res.session);
      setCode("");
      setInfo(`Sent a new code to ${res.email}.`);
    } catch (err) {
      setError(
        err instanceof CognitoError ? err.message : "Failed to resend code."
      );
    } finally {
      setLoading(false);
    }
  }

  return (
    <div className="auth-container">
      <div className="card auth-card">
        <div className="auth-header">
          <h1 className="brand-title">PodBlock</h1>
          <p className="muted">Ad-free podcast feeds. Invite-only access.</p>
        </div>

        {error && (
          <div className="banner banner-error" role="alert">
            {error}
          </div>
        )}
        {info && <div className="banner banner-info">{info}</div>}

        {step === "email" ? (
          <form onSubmit={handleEmailSubmit} className="stack">
            <label className="field">
              <span className="field-label">Email address</span>
              <input
                type="email"
                required
                autoComplete="email"
                autoFocus
                placeholder="you@example.com"
                value={email}
                onChange={(e) => setEmail(e.target.value)}
                disabled={loading}
              />
            </label>
            <button type="submit" className="btn btn-primary" disabled={loading}>
              {loading ? "Sending code..." : "Send sign-in code"}
            </button>
          </form>
        ) : (
          <form onSubmit={handleOtpSubmit} className="stack">
            <label className="field">
              <span className="field-label">One-time verification code</span>
              <input
                type="text"
                inputMode="numeric"
                autoComplete="one-time-code"
                autoFocus
                required
                placeholder="12345678"
                value={code}
                onChange={(e) => setCode(e.target.value)}
                disabled={loading}
              />
            </label>
            <button type="submit" className="btn btn-primary" disabled={loading}>
              {loading ? "Verifying..." : "Verify & sign in"}
            </button>
            <div className="row-between">
              <button
                type="button"
                className="btn btn-ghost"
                onClick={handleResend}
                disabled={loading}
              >
                Resend code
              </button>
              <button
                type="button"
                className="btn btn-ghost"
                onClick={() => {
                  setStep("email");
                  setCode("");
                  setSession("");
                  setError(null);
                  setInfo(null);
                }}
                disabled={loading}
              >
                Change email
              </button>
            </div>
          </form>
        )}
      </div>
    </div>
  );
}
