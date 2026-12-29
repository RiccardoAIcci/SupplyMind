import {
  useEffect, useId, useLayoutEffect, useRef, useState,
  type ComponentPropsWithoutRef, type FormEvent, type KeyboardEvent, type ReactNode,
} from "react";
import {
  ArrowRight, ChevronDown, CircleAlert, Copy, Eye, EyeOff, ShieldCheck, Workflow,
} from "lucide-react";
import { API_BASE, ApiError, apiRequest } from "../../services/api";
import "./auth-portal.css";

type AuthSession = { access_token: string; refresh_token?: string };
type AuthAction = "login" | "invitation" | "oidc";
type FieldName = "email" | "password" | "organization" | "display_name";
type FieldErrors = Partial<Record<FieldName, string>>;
type AuthDiagnostic = { message: string; traceId?: string };
type GatewayState = "connecting" | "ready" | "offline";
type RememberedLogin = { email: string; organization: string };

const REMEMBER_KEY = "supplymind_remembered_login";
const DEMO_PASSWORD = "ChangeMe123!";
const INVITATION_PASSWORD_LENGTH = 10;
const OIDC_UNAVAILABLE = "当前环境尚未配置企业单点登录（OIDC），请使用账号密码登录";

const ORGANIZATIONS = [
  { name: "示范制造集团", slug: "demo-factory" },
  { name: "南方制造事业部", slug: "demo-south" },
] as const;

const DEMO_ROLES = [
  { name: "组织管理员", email: "admin@demo.local", organization: "demo-factory" },
  { name: "供应链分析师", email: "analyst@demo.local", organization: "demo-factory" },
  { name: "只读访客", email: "viewer@demo.local", organization: "demo-factory" },
  { name: "南方事业部管理员", email: "south-admin@demo.local", organization: "demo-south" },
] as const;

const ERROR_MESSAGES: Readonly<Record<string, string>> = {
  "invalid credentials": "邮箱、密码或组织标识不正确，请核对后重试",
  "organization membership required": "当前账号尚未加入该组织或已被停用，请联系组织管理员",
  "oidc is not configured": OIDC_UNAVAILABLE,
  "当前环境未配置企业单点登录（oidc）": OIDC_UNAVAILABLE,
  "organization not found": "未找到该组织标识，请核对后重试",
  "account authentication required": "请输入该账号的现有密码以接受邀请",
  "account is already an organization member": "该账号已加入组织，请直接登录",
};

const REQUEST_FAILURES = {
  login: "登录失败，请检查网络或稍后重试",
  invitation: "接受邀请失败，请核对邀请链接或稍后重试",
  oidc: "企业身份认证服务暂不可用，请稍后重试",
} satisfies Record<AuthAction, string>;

const GATEWAY_LABELS: Record<GatewayState, string> = {
  connecting: "正在连接安全网关…",
  ready: "核心引擎在线 · PostgreSQL / Redis 就绪",
  offline: "核心依赖异常，暂不可用",
};

function readRememberedLogin(): RememberedLogin | null {
  try {
    const saved = JSON.parse(localStorage.getItem(REMEMBER_KEY) ?? "null");
    if (typeof saved?.email === "string" && typeof saved?.organization === "string"
      && saved.email.trim() && saved.organization.trim()) {
      return { email: saved.email, organization: saved.organization };
    }
  } catch {
    // An unavailable or invalid cache must not prevent sign-in.
  }
  return null;
}

function saveRememberedLogin(account: RememberedLogin | null) {
  try {
    if (account) localStorage.setItem(REMEMBER_KEY, JSON.stringify(account));
    else localStorage.removeItem(REMEMBER_KEY);
  } catch {
    // The browser may disallow optional account prefill.
  }
}

function diagnose(error: unknown, fallback: string): AuthDiagnostic {
  const rawMessage = error instanceof Error ? error.message : "";
  const suffix = rawMessage.match(/(?:\s*[（(]\s*Trace ID\s*[:：]\s*([\w-]+)\s*[）)])+\s*$/i);
  const detail = rawMessage.slice(0, suffix?.index).trim();
  const normalized = detail.toLowerCase();
  return {
    message: Object.hasOwn(ERROR_MESSAGES, normalized)
      ? ERROR_MESSAGES[normalized]
      : /\p{Script=Han}/u.test(detail) ? detail : fallback,
    traceId: (error instanceof ApiError ? error.traceId : undefined) || suffix?.[1],
  };
}

async function responseError(response: Response, fallback: string) {
  const payload = await response.json().catch(() => null);
  const detail = typeof payload?.detail === "string" ? payload.detail : fallback;
  return new ApiError(response.status, detail, response.headers.get("x-trace-id") || undefined);
}

function passwordStrength(password: string) {
  const length = [...password].length;
  if (!length) return { level: 0, label: "待输入" };
  if (length < INVITATION_PASSWORD_LENGTH) return { level: 1, label: "长度不足 10 位" };
  const categories = [/[\p{Ll}\p{Lm}\p{Lo}]/u, /[\p{Lu}\p{Lt}]/u, /\p{N}/u, /[^\p{L}\p{N}\s]/u];
  const categoryCount = categories.filter((category) => category.test(password)).length;
  if (categoryCount < 2) return { level: 1, label: "字符类型单一" };
  if (length >= 12 && categoryCount >= 3) {
    return { level: 3, label: "高强度" };
  }
  return { level: 2, label: "强度良好" };
}

function PortalHeader({ gateway, retrying, onRetry }: {
  gateway: GatewayState;
  retrying: boolean;
  onRetry: () => void;
}) {
  return (
    <header className="auth-identity">
      <div className="auth-identity-inner">
        <div className="auth-wordmark" translate="no">
          <span className="auth-brand-icon"><Workflow size={20} strokeWidth={1.7} aria-hidden="true" /></span>
          <strong>SupplyMind</strong>
        </div>
        <div className="auth-gateway" data-state={gateway}>
          <p className="auth-gateway-status" role="status">
            <span aria-hidden="true" />{GATEWAY_LABELS[gateway]}
          </p>
          {(gateway === "offline" || retrying) && (
            <button type="button" className="auth-gateway-retry" aria-disabled={retrying} onClick={onRetry}>
              重试检查
            </button>
          )}
        </div>
      </div>
    </header>
  );
}

// Public sample from database/seeds/postgresql/001_supply_chain.sql.
const INVENTORY_EXAMPLE = {
  factory: "成都工厂",
  material: "控制器总成",
  code: "MAT-001",
  onHand: 36,
  safetyStock: 100,
};

function InventoryLedger() {
  const id = useId();
  const { factory, material, code, onHand, safetyStock } = INVENTORY_EXAMPLE;

  return (
    <section className="auth-overview" aria-labelledby={id + "-intro"}>
      <div className="auth-overview-inner">
        <h2 className="auth-overview-title" id={id + "-intro"}>查库存，也查来处。</h2>
        <article className="auth-ledger" aria-labelledby={id + "-ledger"}>
          <header className="auth-ledger-heading">
            <h3 id={id + "-ledger"}>库存预警核对单</h3>
            <span>演示样例</span>
          </header>
          <dl className="auth-ledger-details">
            <div>
              <dt>工厂</dt>
              <dd>{factory}</dd>
            </div>
            <div>
              <dt>物料</dt>
              <dd>{material} <span className="auth-material-code" translate="no">{code}</span></dd>
            </div>
          </dl>
          <div className="auth-ledger-comparison">
            <dl className="auth-ledger-values">
              <div>
                <dt>现存量</dt>
                <dd>{onHand}</dd>
              </div>
              <div>
                <dt>安全库存</dt>
                <dd>{safetyStock}</dd>
              </div>
            </dl>
            <div className="auth-ledger-scale" aria-hidden="true">
              <div className="auth-ledger-track"><span style={{ inlineSize: `${onHand / safetyStock * 100}%` }} /></div>
              <div className="auth-ledger-ticks"><span>0</span><span>安全库存线</span></div>
            </div>
            <p className="auth-ledger-warning">
              <CircleAlert size={16} aria-hidden="true" />
              <span>低于安全库存 <strong>{safetyStock - onHand}</strong></span>
            </p>
          </div>
          <footer className="auth-ledger-source">
            <p>现存量取自工厂库存快照，安全库存取自物料主数据。</p>
            <p>PostgreSQL 演示种子 <code translate="no">001_supply_chain.sql</code></p>
          </footer>
        </article>
      </div>
    </section>
  );
}

type AuthFieldProps = Omit<ComponentPropsWithoutRef<"input">, "id" | "name"> & {
  name: FieldName;
  label: string;
  error?: string;
  action?: ReactNode;
  children?: ReactNode;
};

function AuthField({ name, label, error, action, children, "aria-describedby": hint, ...input }: AuthFieldProps) {
  const id = useId();
  const errorId = id + "-error";
  const description = [error ? errorId : undefined, hint].filter(Boolean).join(" ") || undefined;
  return (
    <div className="auth-field">
      <label htmlFor={id}>{label}</label>
      <div className="auth-input-frame" data-invalid={Boolean(error)}>
        <input {...input} id={id} name={name} aria-invalid={error ? true : undefined} aria-describedby={description} />
        {action}
      </div>
      {error && <p className="auth-field-error" id={errorId}>{error}</p>}
      {children}
    </div>
  );
}

function DiagnosticCard({ diagnostic }: { diagnostic: AuthDiagnostic }) {
  const [copyLabel, setCopyLabel] = useState("复制追踪码");
  const { message, traceId } = diagnostic;

  async function copyTrace() {
    if (!traceId) return;
    try {
      await navigator.clipboard.writeText(traceId);
      setCopyLabel("已复制");
    } catch {
      setCopyLabel("复制失败，重试");
    }
  }

  return (
    <div className="auth-diagnostic" role="alert">
      <CircleAlert size={18} aria-hidden="true" />
      <div>
        <p>{message}</p>
        {traceId && (
          <div className="auth-diagnostic-actions">
            <span className="auth-trace">追踪码 <code>{traceId.slice(0, 8)}</code></span>
            <button type="button" className="auth-copy" onClick={() => void copyTrace()}>
              <Copy size={14} aria-hidden="true" /><span aria-live="polite">{copyLabel}</span>
            </button>
          </div>
        )}
      </div>
    </div>
  );
}

export function AuthScreen({ inviteToken, onAuthenticated }: {
  inviteToken: string;
  onAuthenticated: (session: AuthSession) => void;
}) {
  const isInvitation = Boolean(inviteToken);
  const id = useId();
  const form = useRef<HTMLFormElement>(null);
  const focusField = useRef<FieldName | null>(null);
  const activeRequest = useRef<AbortController | null>(null);
  const [fields, setFields] = useState(() => {
    const saved = isInvitation ? null : readRememberedLogin();
    return { email: saved?.email ?? "", organization: saved?.organization ?? "", remember: Boolean(saved), password: "", display_name: "" };
  });
  const [errors, setErrors] = useState<FieldErrors>({});
  const [diagnostic, setDiagnostic] = useState<AuthDiagnostic | null>(null);
  const [busy, setBusy] = useState<AuthAction | null>(null);
  const [gateway, setGateway] = useState<GatewayState>("connecting");
  const [gatewayProbeAttempt, setGatewayProbeAttempt] = useState(0);
  const [oidcEnabled, setOidcEnabled] = useState<boolean | null>(null);
  const [showPassword, setShowPassword] = useState(false);
  const [capsLocked, setCapsLocked] = useState(false);

  useEffect(() => {
    const probe = new AbortController();
    const init: RequestInit = { signal: probe.signal, cache: "no-store" };
    const timeout = window.setTimeout(() => probe.abort(), 6000);
    let mounted = true;

    void apiRequest<{ status: string; dependencies?: { postgres?: string; redis?: string } }>(API_BASE, "", "/health/ready", init)
      .then((health) => {
        if (!mounted) return;
        const ready = health?.status === "ready" && health.dependencies?.postgres === "ok" && health.dependencies.redis === "ok";
        setGateway(ready ? "ready" : "offline");
      })
      .catch(() => { if (mounted) setGateway("offline"); });

    if (!isInvitation) {
      void apiRequest<{ oidc_enabled?: boolean }>(API_BASE, "", "/auth/providers", init)
        .then((providers) => {
          if (mounted && typeof providers?.oidc_enabled === "boolean") setOidcEnabled(providers.oidc_enabled);
        })
        .catch(() => { /* Older servers can still handle an OIDC start request. */ });
    }

    return () => {
      mounted = false;
      window.clearTimeout(timeout);
      probe.abort();
    };
  }, [isInvitation, gatewayProbeAttempt]);

  useEffect(() => () => {
    const request = activeRequest.current;
    activeRequest.current = null;
    request?.abort();
  }, [isInvitation]);

  useLayoutEffect(() => {
    if (busy !== null || !focusField.current) return;
    const input = form.current?.elements.namedItem(focusField.current);
    if (input instanceof HTMLInputElement) input.focus();
    focusField.current = null;
  }, [busy, errors]);

  function retryGateway() {
    if (gateway !== "offline") return;
    setGateway("connecting");
    setGatewayProbeAttempt((attempt) => attempt + 1);
  }

  function updateFields(next: Partial<Record<FieldName, string>>) {
    setFields((previous) => ({ ...previous, ...next }));
    setErrors((previous) => {
      const remaining = { ...previous };
      for (const name of Object.keys(next) as FieldName[]) delete remaining[name];
      return remaining;
    });
  }

  function showFieldErrors(next: FieldErrors, first = Object.keys(next)[0] as FieldName | undefined) {
    focusField.current = first ?? null;
    setErrors(next);
  }

  function checkCapsLock(event: KeyboardEvent<HTMLInputElement>) {
    setCapsLocked(event.getModifierState("CapsLock"));
  }

  async function runRequest(action: AuthAction, handler: (signal: AbortSignal) => Promise<void>) {
    if (activeRequest.current) return;
    const request = new AbortController();
    activeRequest.current = request;
    setDiagnostic(null);
    setBusy(action);
    // The OIDC start request includes an identity-provider discovery round trip.
    const timeout = action === "oidc" ? window.setTimeout(() => request.abort(), 8000) : undefined;
    try {
      await handler(request.signal);
    } catch (error) {
      if (activeRequest.current !== request) return;
      const next = diagnose(error, REQUEST_FAILURES[action]);
      setDiagnostic(next);
      if (action === "login") {
        setFields((previous) => ({ ...previous, password: "" }));
        focusField.current = "password";
      }
      if (action === "oidc" && next.message === OIDC_UNAVAILABLE) setOidcEnabled(false);
    } finally {
      window.clearTimeout(timeout);
      if (activeRequest.current === request) {
        activeRequest.current = null;
        setBusy(null);
      }
    }
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (activeRequest.current) return;

    const email = fields.email.trim();
    const organization = fields.organization.trim();
    const displayName = fields.display_name.trim();
    const next: FieldErrors = {};
    if (isInvitation) {
      if ([...displayName].length < 2) next.display_name = "请输入至少 2 个字符的显示名称";
      if ([...fields.password].length < INVITATION_PASSWORD_LENGTH) next.password = "请输入至少 10 位的密码";
    } else {
      const emailInput = event.currentTarget.elements.namedItem("email") as HTMLInputElement;
      if (!email) next.email = "请输入登录邮箱";
      else if (emailInput.validity.typeMismatch) next.email = "请输入有效的邮箱地址";
      if (!fields.password) next.password = "请输入登录密码";
      if (!organization) next.organization = "请输入组织标识";
    }
    showFieldErrors(next);
    if (Object.keys(next).length) {
      setDiagnostic(null);
      return;
    }

    const action = isInvitation ? "invitation" : "login";
    void runRequest(action, async (signal) => {
      let session: AuthSession;
      if (isInvitation) {
        // A 401 here asks for an existing member's password. Preserve the invitation
        // page instead of using the authenticated client's session-expiry redirect.
        const response = await fetch(API_BASE + "/members/invitations/accept", {
          method: "POST", headers: { "Content-Type": "application/json" }, signal,
          body: JSON.stringify({ token: inviteToken, display_name: displayName, password: fields.password }),
        });
        if (!response.ok) throw await responseError(response, REQUEST_FAILURES.invitation);
        session = await response.json();
      } else {
        session = await apiRequest<AuthSession>(API_BASE, "", "/auth/login", {
          method: "POST", signal,
          body: JSON.stringify({ email, password: fields.password, organization_slug: organization }),
        });
      }
      if (signal.aborted) return;
      if (typeof session?.access_token !== "string" || !session.access_token) {
        throw new Error("认证服务未返回有效会话，请稍后重试");
      }
      onAuthenticated(session);
      if (!isInvitation && fields.remember) saveRememberedLogin({ email, organization });
    });
  }

  function startOidc() {
    if (activeRequest.current) return;
    const organization = fields.organization.trim();
    if (!organization) {
      setDiagnostic(null);
      showFieldErrors({ ...errors, organization: "请先填写或选择组织标识后再发起单点登录" }, "organization");
      return;
    }
    if (oidcEnabled === false) {
      setDiagnostic({ message: OIDC_UNAVAILABLE });
      return;
    }

    void runRequest("oidc", async (signal) => {
      const params = new URLSearchParams({ organization_slug: organization });
      const endpoint = API_BASE + "/auth/oidc/start?" + params;
      const response = await fetch(endpoint, { redirect: "manual", cache: "no-store", signal });

      if (signal.aborted) return;
      if (response.type === "opaqueredirect") {
        // Fetch masks Location. Only replay the configured start URL after it confirms a redirect.
        window.location.assign(endpoint);
        return;
      }
      if ([301, 302, 303, 307, 308].includes(response.status)) {
        const location = response.headers.get("location");
        if (location) {
          const target = new URL(location, new URL(endpoint, window.location.href));
          if (["https:", "http:"].includes(target.protocol) && !target.username && !target.password) {
            window.location.assign(target.href);
            return;
          }
        }
      } else if (!response.ok) {
        throw await responseError(response, REQUEST_FAILURES.oidc);
      }
      throw new Error("单点登录未返回可用的企业身份认证地址，请稍后重试");
    });
  }

  const strength = isInvitation ? passwordStrength(fields.password) : null;
  const passwordHint = [capsLocked ? id + "-caps" : null, strength ? id + "-strength" : null].filter(Boolean).join(" ");
  const disabled = busy !== null;

  return (
    <main className="login-page auth-portal">
      <PortalHeader gateway={gateway} retrying={gateway === "connecting" && gatewayProbeAttempt > 0} onRetry={retryGateway} />
      <section className="auth-console" aria-labelledby={id + "-title"}>
        <div className="auth-panel">
          <header className="auth-panel-header">
            <h1 id={id + "-title"}>{isInvitation ? "加入工作区" : "登录工作区"}</h1>
            <p>{isInvitation ? "设置个人账户，加入受邀的组织。" : "使用组织账户进入供应链运营工作台。"}</p>
          </header>
          <form ref={form} className="auth-form" onSubmit={submit} noValidate>
            {isInvitation ? (
              <AuthField name="display_name" label="显示名称" required minLength={2}
                autoComplete="nickname" placeholder="例如：王小明" value={fields.display_name}
                onChange={(event) => updateFields({ display_name: event.target.value })} error={errors.display_name} disabled={disabled} />
            ) : (
              <AuthField name="email" label="登录邮箱" type="email" required
                autoComplete="username" autoCapitalize="none" spellCheck={false} placeholder="name@company.com" value={fields.email}
                onChange={(event) => updateFields({ email: event.target.value })} error={errors.email} disabled={disabled} />
            )}
            <AuthField
              name="password" label={isInvitation ? "设置密码" : "登录密码"}
              type={showPassword ? "text" : "password"} required minLength={isInvitation ? INVITATION_PASSWORD_LENGTH : undefined}
              autoComplete={isInvitation ? "new-password" : "current-password"} autoCapitalize="none" spellCheck={false}
              placeholder={isInvitation ? "至少 10 位" : "输入登录密码"} value={fields.password}
              onChange={(event) => updateFields({ password: event.target.value })} error={errors.password} disabled={disabled}
              onKeyDown={checkCapsLock} onKeyUp={checkCapsLock} onBlur={() => setCapsLocked(false)}
              aria-describedby={passwordHint || undefined}
              action={(
                <button className="auth-password-toggle" type="button" disabled={disabled}
                  onClick={() => setShowPassword((value) => !value)}
                  aria-label={showPassword ? "隐藏密码" : "显示密码"} title={showPassword ? "隐藏密码" : "显示密码"}>
                  {showPassword ? <EyeOff size={18} aria-hidden="true" /> : <Eye size={18} aria-hidden="true" />}
                </button>
              )}
            >
              {capsLocked && <p id={id + "-caps"} className="auth-caps" role="status">大写锁定已开启</p>}
              {strength && (
                <div className="auth-strength" data-level={strength.level}>
                  <div className="auth-strength-track" aria-hidden="true"><span /><span /><span /></div>
                  <p id={id + "-strength"} aria-live="polite">密码强度 <span>{strength.label}</span></p>
                </div>
              )}
            </AuthField>
            {!isInvitation && (
              <>
                <AuthField name="organization" label="组织标识" required
                  autoComplete="off" autoCapitalize="none" spellCheck={false}
                  placeholder="输入组织标识" value={fields.organization}
                  onChange={(event) => updateFields({ organization: event.target.value })} error={errors.organization} disabled={disabled}>
                  <div className="auth-choices" role="group" aria-label="常用组织">
                    {ORGANIZATIONS.map(({ name, slug }) => (
                      <button key={slug} type="button" className="auth-chip" disabled={disabled}
                        aria-pressed={fields.organization.trim() === slug} onClick={() => updateFields({ organization: slug })}>
                        {name} <code translate="no">({slug})</code>
                      </button>
                    ))}
                  </div>
                </AuthField>
                <label className="auth-remember">
                  <input type="checkbox" checked={fields.remember} disabled={disabled} onChange={(event) => {
                    const remember = event.target.checked;
                    setFields((previous) => ({ ...previous, remember }));
                    if (!remember) saveRememberedLogin(null);
                  }} />
                  <span>记住组织与邮箱</span>
                </label>
              </>
            )}
            {diagnostic && <DiagnosticCard key={diagnostic.message + diagnostic.traceId} diagnostic={diagnostic} />}
            <div className="auth-actions">
              <button type="submit" className="auth-submit" disabled={disabled}>
                {isInvitation ? (busy ? "正在接受邀请…" : "接受邀请并进入") : (busy === "login" ? "正在验证…" : "登录工作区")}
                <ArrowRight size={18} aria-hidden="true" />
              </button>
              {!isInvitation && (
                <div className="auth-oidc">
                  <button type="button" className="auth-sso" onClick={startOidc} disabled={disabled}
                    aria-describedby={oidcEnabled === false ? id + "-oidc-status" : undefined}>
                    <ShieldCheck size={16} aria-hidden="true" />
                    {busy === "oidc" ? "正在检查单点登录…" : "使用企业单点登录"}
                  </button>
                  {oidcEnabled === false && <span className="auth-provider-status" id={id + "-oidc-status"}>未配置</span>}
                </div>
              )}
            </div>
          </form>
          {!isInvitation && (
            <details className="auth-demo">
              <summary>
                <span>演示角色快捷填入</span>
                <ChevronDown size={16} aria-hidden="true" />
              </summary>
              <div className="auth-choices">
                {DEMO_ROLES.map(({ name, email, organization }) => (
                  <button key={email} type="button" className="auth-chip" disabled={disabled}
                    onClick={() => {
                      setShowPassword(false);
                      setDiagnostic(null);
                      updateFields({ email, organization, password: DEMO_PASSWORD });
                    }}>
                    {name}
                  </button>
                ))}
              </div>
            </details>
          )}
        </div>
      </section>
      <InventoryLedger />
    </main>
  );
}
