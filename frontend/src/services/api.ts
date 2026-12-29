import { clearSessionCache } from "./session-cache";

export const API_BASE =
  import.meta.env.VITE_API_BASE ||
  import.meta.env.VITE_API_BASE_URL ||
  "/api/v1";

export class ApiError extends Error {
  status: number;
  traceId?: string;

  constructor(status: number, message: string, traceId?: string) {
    super(traceId ? `${message}（Trace ID: ${traceId}）` : message);
    this.name = "ApiError";
    this.status = status;
    this.traceId = traceId;
  }
}

type TokenPair = { access_token: string; refresh_token?: string };

export const AUTH_EXPIRED_EVENT = "supplymind:auth-expired";
const ACCESS_TOKEN_KEY = "supplymind_token";
const REFRESH_TOKEN_KEY = "supplymind_refresh";

let refreshInFlight: Promise<TokenPair> | null = null;

/** Remove stale credentials so a broken session cannot loop on 401 responses. */
export function clearStoredSession() {
  clearSessionCache();
  try {
    localStorage.removeItem(ACCESS_TOKEN_KEY);
    localStorage.removeItem(REFRESH_TOKEN_KEY);
  } catch {
    // Storage can be unavailable (private mode / SSR); nothing else to clear.
  }
}

/** Clear credentials, notify mounted screens and return to the login route. */
export function expireSession() {
  clearStoredSession();
  if (typeof window === "undefined") return;
  window.dispatchEvent(new CustomEvent(AUTH_EXPIRED_EVENT));
  const path = window.location?.pathname;
  if (path && path !== "/") window.location.assign("/");
}

async function refreshAccessToken(baseUrl: string, refreshToken: string): Promise<TokenPair> {
  refreshInFlight ??= fetch(`${baseUrl}/auth/refresh`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ refresh_token: refreshToken }),
  })
    .then(async (response) => {
      if (!response.ok) {
        throw new ApiError(response.status, "登录已过期，请重新登录", response.headers.get("x-trace-id") || undefined);
      }
      return (await response.json()) as TokenPair;
    })
    .finally(() => {
      refreshInFlight = null;
    });
  return refreshInFlight;
}

export async function apiRequest<T>(
  baseUrl: string,
  token: string,
  path: string,
  init?: RequestInit,
  refreshToken?: string,
  onTokenUpdate?: (accessToken: string, refreshToken: string) => void,
  read?: (response: Response) => Promise<T>,
): Promise<T> {
  const request = (accessToken: string) => {
    const isFormData = typeof FormData !== "undefined" && init?.body instanceof FormData;
    const headers: HeadersInit = {
      ...(accessToken ? { Authorization: `Bearer ${accessToken}` } : {}),
      ...(init?.body && !isFormData ? { "Content-Type": "application/json" } : {}),
      ...(init?.headers || {}),
    };
    return fetch(`${baseUrl}${path}`, { ...init, headers });
  };
  let response = await request(token);
  // A login/refresh endpoint legitimately returns 401 for bad credentials; only
  // protected calls should tear down an expired session.
  const authEndpoint = path.startsWith("/auth/");
  if (response.status === 401 && !authEndpoint) {
    if (refreshToken) {
      let refreshed: TokenPair;
      try {
        refreshed = await refreshAccessToken(baseUrl, refreshToken);
      } catch (cause) {
        expireSession();
        if (cause instanceof ApiError) throw cause;
        throw new ApiError(401, "登录已过期，请重新登录");
      }
      const nextRefresh = refreshed.refresh_token || refreshToken;
      onTokenUpdate?.(refreshed.access_token, nextRefresh);
      response = await request(refreshed.access_token);
    }
    if (response.status === 401) {
      expireSession();
      throw new ApiError(401, "登录已过期，请重新登录");
    }
  }
  if (!response.ok) {
    const payload = await response.json().catch(() => ({}));
    const detail = payload.detail;
    const message = typeof detail === "string"
      ? detail
      : detail && typeof detail === "object"
        ? `${String(detail.message || "请求失败")}${detail.hint ? `：${String(detail.hint)}` : ""}`
        : "请求失败";
    throw new ApiError(response.status, message, response.headers.get("x-trace-id") || undefined);
  }
  return response.status === 204 ? (undefined as T) : read ? read(response) : response.json();
}

/**
 * Authenticated binary download. Reuses the 401 refresh-and-retry flow and
 * surfaces the backend trace id when the response is an error.
 */
export function apiBlob(
  baseUrl: string,
  token: string,
  path: string,
  init?: RequestInit,
  refreshToken?: string,
  onTokenUpdate?: (accessToken: string, refreshToken: string) => void,
): Promise<Blob> {
  return apiRequest<Blob>(
    baseUrl,
    token,
    path,
    init,
    refreshToken,
    onTokenUpdate,
    (response) => response.blob(),
  );
}
