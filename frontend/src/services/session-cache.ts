import type { OrganizationSummary } from "../app/domain-types";

const ORG_CACHE_KEY = "supplymind_org_cache";
const STATUS_CACHE_KEY = "supplymind_status_cache";

type OrgCacheEnvelope = { token: string; organization: OrganizationSummary };
type StatusCacheEnvelope = { token: string; status: "ready" | "degraded" };

function currentToken(): string {
  try {
    return typeof localStorage !== "undefined" ? localStorage.getItem("supplymind_token") || "" : "";
  } catch {
    return "";
  }
}

export function readCachedOrganization(token = currentToken()): OrganizationSummary | null {
  if (!token || typeof sessionStorage === "undefined") return null;
  try {
    const raw = sessionStorage.getItem(ORG_CACHE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as OrgCacheEnvelope;
    return parsed?.token === token ? parsed.organization : null;
  } catch {
    return null;
  }
}

export function writeCachedOrganization(organization: OrganizationSummary, token = currentToken()): void {
  if (!token || typeof sessionStorage === "undefined") return;
  try {
    sessionStorage.setItem(ORG_CACHE_KEY, JSON.stringify({ token, organization } satisfies OrgCacheEnvelope));
    if (typeof window !== "undefined") window.dispatchEvent(new Event("supplymind:org-cached"));
  } catch {
    // Ignore private-mode storage quota errors cleanly.
  }
}

export function readCachedSystemStatus(token = currentToken()): "ready" | "degraded" | undefined {
  if (!token || typeof sessionStorage === "undefined") return undefined;
  try {
    const raw = sessionStorage.getItem(STATUS_CACHE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as StatusCacheEnvelope;
    return parsed?.token === token ? parsed.status : undefined;
  } catch {
    return undefined;
  }
}

export function writeCachedSystemStatus(status: "ready" | "degraded", token = currentToken()): void {
  if (!token || typeof sessionStorage === "undefined") return;
  try {
    sessionStorage.setItem(STATUS_CACHE_KEY, JSON.stringify({ token, status } satisfies StatusCacheEnvelope));
  } catch {
    // Ignore storage quota errors cleanly.
  }
}

export function clearSessionCache(): void {
  try {
    if (typeof sessionStorage !== "undefined") {
      sessionStorage.removeItem(ORG_CACHE_KEY);
      sessionStorage.removeItem(STATUS_CACHE_KEY);
    }
  } catch {
    // Ignore storage cleanup errors cleanly.
  }
}
