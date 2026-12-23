const AUTH_STORAGE_KEY = "podblock_cognito_tokens";

export interface StoredAuthTokens {
  idToken: string;
  accessToken: string;
  refreshToken: string;
  expiresAt: number;
  email: string;
}

export interface InitiateOtpResult {
  challengeName: string;
  session: string;
  email: string;
}

export class CognitoError extends Error {
  code: string;

  constructor(code: string, message: string) {
    super(message);
    this.name = "CognitoError";
    this.code = code;
  }
}

function getCognitoConfig(): { endpoint: string; clientId: string } {
  const region = (import.meta.env.VITE_AWS_REGION || "us-east-1").trim();
  const clientId = (import.meta.env.VITE_COGNITO_CLIENT_ID || "").trim();
  if (!clientId) {
    throw new CognitoError(
      "MissingConfiguration",
      "VITE_COGNITO_CLIENT_ID is not configured."
    );
  }
  return {
    endpoint: `https://cognito-idp.${region}.amazonaws.com/`,
    clientId,
  };
}

async function cognitoRpc<TResponse>(
  action: "InitiateAuth" | "RespondToAuthChallenge",
  payload: Record<string, unknown>
): Promise<TResponse> {
  const { endpoint } = getCognitoConfig();
  const res = await fetch(endpoint, {
    method: "POST",
    headers: {
      "Content-Type": "application/x-amz-json-1.1",
      "X-Amz-Target": `AWSCognitoIdentityProviderService.${action}`,
    },
    body: JSON.stringify(payload),
  });

  const data = (await res.json().catch(() => ({}))) as Record<string, unknown>;
  if (!res.ok) {
    const rawType = typeof data.__type === "string" ? data.__type : "CognitoError";
    const code = rawType.includes("#") ? rawType.split("#")[1] : rawType;
    const message =
      (typeof data.message === "string" && data.message) ||
      (typeof data.Message === "string" && data.Message) ||
      "Authentication request failed.";
    throw new CognitoError(code, message);
  }

  return data as TResponse;
}

export function getCachedTokens(): StoredAuthTokens | null {
  try {
    const raw = localStorage.getItem(AUTH_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<StoredAuthTokens>;
    if (
      typeof parsed.idToken === "string" &&
      typeof parsed.refreshToken === "string" &&
      typeof parsed.expiresAt === "number"
    ) {
      return {
        idToken: parsed.idToken,
        accessToken: typeof parsed.accessToken === "string" ? parsed.accessToken : "",
        refreshToken: parsed.refreshToken,
        expiresAt: parsed.expiresAt,
        email: typeof parsed.email === "string" ? parsed.email : "",
      };
    }
    return null;
  } catch {
    return null;
  }
}

function saveTokens(tokens: StoredAuthTokens): void {
  try {
    localStorage.setItem(AUTH_STORAGE_KEY, JSON.stringify(tokens));
  } catch {
    // ignore storage errors
  }
}

export function clearTokens(): void {
  try {
    localStorage.removeItem(AUTH_STORAGE_KEY);
  } catch {
    // ignore storage errors
  }
}

export function hasCachedSession(): boolean {
  return getCachedTokens() !== null;
}

const AUTH_REJECT_CODES = new Set([
  "NotAuthorizedException",
  "UserNotFoundException",
  "UserNotConfirmedException",
  "ResourceNotFoundException",
  "InvalidParameterException",
  "RefreshTokenExpiredException",
]);

interface AuthenticationResult {
  IdToken?: string;
  AccessToken?: string;
  RefreshToken?: string;
  ExpiresIn?: number;
}

interface CognitoAuthResponse {
  ChallengeName?: string;
  Session?: string;
  AuthenticationResult?: AuthenticationResult;
}

export async function initiateEmailOtp(email: string): Promise<InitiateOtpResult> {
  const { clientId } = getCognitoConfig();
  const normalizedEmail = email.trim().toLowerCase();

  const res = await cognitoRpc<CognitoAuthResponse>("InitiateAuth", {
    AuthFlow: "USER_AUTH",
    ClientId: clientId,
    AuthParameters: {
      USERNAME: normalizedEmail,
      PREFERRED_CHALLENGE: "EMAIL_OTP",
    },
  });

  if (res.AuthenticationResult?.IdToken && res.AuthenticationResult?.RefreshToken) {
    const expiresIn = res.AuthenticationResult.ExpiresIn ?? 3600;
    saveTokens({
      idToken: res.AuthenticationResult.IdToken,
      accessToken: res.AuthenticationResult.AccessToken ?? "",
      refreshToken: res.AuthenticationResult.RefreshToken,
      expiresAt: Date.now() + expiresIn * 1000,
      email: normalizedEmail,
    });
    return { challengeName: "AUTHENTICATED", session: "", email: normalizedEmail };
  }

  if (!res.Session) {
    throw new CognitoError(
      "MissingSession",
      "Cognito did not return an OTP challenge session."
    );
  }

  return {
    challengeName: res.ChallengeName || "EMAIL_OTP",
    session: res.Session,
    email: normalizedEmail,
  };
}

export async function respondToEmailOtp(
  email: string,
  code: string,
  session: string
): Promise<StoredAuthTokens> {
  const { clientId } = getCognitoConfig();
  const normalizedEmail = email.trim().toLowerCase();

  const res = await cognitoRpc<CognitoAuthResponse>("RespondToAuthChallenge", {
    ClientId: clientId,
    ChallengeName: "EMAIL_OTP",
    Session: session,
    ChallengeResponses: {
      USERNAME: normalizedEmail,
      EMAIL_OTP_CODE: code.trim(),
    },
  });

  const auth = res.AuthenticationResult;
  if (!auth?.IdToken || !auth?.RefreshToken) {
    throw new CognitoError(
      "IncompleteAuthResult",
      "Verification did not return authentication tokens."
    );
  }

  const expiresIn = auth.ExpiresIn ?? 3600;
  const tokens: StoredAuthTokens = {
    idToken: auth.IdToken,
    accessToken: auth.AccessToken ?? "",
    refreshToken: auth.RefreshToken,
    expiresAt: Date.now() + expiresIn * 1000,
    email: normalizedEmail,
  };
  saveTokens(tokens);
  return tokens;
}

let inFlightRefresh: Promise<StoredAuthTokens | null> | null = null;

export async function refreshAuthTokens(): Promise<StoredAuthTokens | null> {
  if (inFlightRefresh) {
    return inFlightRefresh;
  }

  inFlightRefresh = (async () => {
    const cached = getCachedTokens();
    if (!cached?.refreshToken) {
      clearTokens();
      return null;
    }

    try {
      const { clientId } = getCognitoConfig();
      const res = await cognitoRpc<CognitoAuthResponse>("InitiateAuth", {
        AuthFlow: "REFRESH_TOKEN_AUTH",
        ClientId: clientId,
        AuthParameters: {
          REFRESH_TOKEN: cached.refreshToken,
        },
      });

      const auth = res.AuthenticationResult;
      if (!auth?.IdToken) {
        clearTokens();
        return null;
      }

      const expiresIn = auth.ExpiresIn ?? 3600;
      const updated: StoredAuthTokens = {
        idToken: auth.IdToken,
        accessToken: auth.AccessToken ?? cached.accessToken,
        refreshToken: auth.RefreshToken ?? cached.refreshToken,
        expiresAt: Date.now() + expiresIn * 1000,
        email: cached.email,
      };
      saveTokens(updated);
      return updated;
    } catch (err) {
      if (err instanceof CognitoError && AUTH_REJECT_CODES.has(err.code)) {
        clearTokens();
      }
      return null;
    }
  })().finally(() => {
    inFlightRefresh = null;
  });

  return inFlightRefresh;
}

export async function getValidIdToken(forceRefresh = false): Promise<string | null> {
  const cached = getCachedTokens();
  if (!cached) return null;

  const expiresSoon = cached.expiresAt - Date.now() < 60_000;
  if (!forceRefresh && !expiresSoon) {
    return cached.idToken;
  }

  const refreshed = await refreshAuthTokens();
  return refreshed?.idToken ?? null;
}
