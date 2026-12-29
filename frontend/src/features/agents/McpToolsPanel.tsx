import { useEffect, useMemo, useState, type FormEvent } from "react";
import { BarChart3, BookOpen, Database, FileText, Network, ServerCog, Wrench } from "lucide-react";
import type { MCPServer } from "../../app/domain-types";
import { Badge, Button, Card, Input, Select } from "../../design-system/primitives";

type Tool = {
  name: string;
  title: string;
  category: string;
  description: string;
  side_effect: string;
  input_fields: { name: string; type: string; required: boolean; description?: string }[];
};
type Catalog = {
  builtin_tools: Tool[];
  external_tools: { name: string; server_name?: string }[];
  external_servers_count: number;
  gateway_status: string;
  stdio_catalog: { key: string; summary?: string }[];
};

const CATEGORY_LABELS: Record<string, string> = {
  all: "全部工具",
  data: "数据查询",
  knowledge: "知识检索",
  ontology: "本体语义",
  visualization: "图表可视化",
  report: "报告导出",
};

const CATEGORY_ICONS = {
  data: Database,
  knowledge: BookOpen,
  ontology: Network,
  visualization: BarChart3,
  report: FileText,
} as const;

const GATEWAY_LABELS: Record<string, string> = {
  healthy: "已连接",
  configured: "已就绪",
  degraded: "降级",
};

export function McpToolsPanel({
  api,
  servers,
  canManage,
  onCreate,
  onTest,
  onToggle,
  onDelete,
}: {
  api: <T>(path: string, init?: RequestInit) => Promise<T>;
  servers: MCPServer[];
  canManage: boolean;
  onCreate: (v: {
    name: string;
    transport: string;
    endpoint?: string;
    stdio_catalog_key?: string;
    auth_token?: string;
  }) => Promise<void>;
  onTest: (id: string) => Promise<void>;
  onToggle: (s: MCPServer) => Promise<void>;
  onDelete: (s: MCPServer) => void;
}) {
  const [catalog, setCatalog] = useState<Catalog>();
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState("all");
  const [expanded, setExpanded] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [form, setForm] = useState({
    name: "",
    transport: "streamable_http",
    endpoint: "",
    stdio_catalog_key: "",
    auth_token: "",
  });

  useEffect(() => {
    void api<Catalog>("/mcp/tools").then(setCatalog).catch(() => setCatalog(undefined));
  }, [api]);

  const tools = useMemo(
    () =>
      (catalog?.builtin_tools ?? []).filter(
        (t) =>
          (filter === "all" || t.category === filter) &&
          `${t.name} ${t.title} ${t.description}`.toLowerCase().includes(query.toLowerCase()),
      ),
    [catalog, filter, query],
  );

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (submitting) return;
    setSubmitting(true);
    try {
      await onCreate({
        ...form,
        endpoint: form.transport === "streamable_http" ? form.endpoint : undefined,
        stdio_catalog_key: form.transport === "stdio" ? form.stdio_catalog_key : undefined,
      });
      setForm({ name: "", transport: "streamable_http", endpoint: "", stdio_catalog_key: "", auth_token: "" });
    } finally {
      setSubmitting(false);
    }
  };

  const gatewayStatus = catalog?.gateway_status ?? "configured";

  return (
    <section className="mcp-workbench">
      <div className="governance-bento" role="region" aria-label="MCP 工具概览">
        <div className="governance-bento__cell">
          <Wrench size={18} aria-hidden="true" />
          <div>
            <small>内置受控工具</small>
            <strong>{catalog?.builtin_tools.length ?? 7}</strong>
          </div>
        </div>
        <div className="governance-bento__cell">
          <ServerCog size={18} aria-hidden="true" />
          <div>
            <small>外部 MCP Server</small>
            <strong>{catalog?.external_servers_count ?? servers.length}</strong>
          </div>
        </div>
        <div className="governance-bento__cell">
          <Database size={18} aria-hidden="true" />
          <div>
            <small>已发现外部工具</small>
            <strong>{catalog?.external_tools.length ?? 0}</strong>
          </div>
        </div>
        <div className="governance-bento__cell">
          <Network size={18} aria-hidden="true" />
          <div>
            <small>MCP 工具网关</small>
            <strong><span className={`governance-state-dot ${gatewayStatus === "degraded" ? "is-warn" : "is-ok"}`} aria-hidden="true" />{GATEWAY_LABELS[gatewayStatus] || gatewayStatus}</strong>
          </div>
        </div>
      </div>

      <Card className="agent-panel">
        <div className="panel-heading">
          <div>
            <strong>平台内置受控 MCP 工具目录</strong>
            <p>所有调用均强制校验租户令牌、RBAC 角色权限、参数 Schema 与审计留痕。</p>
          </div>
          <Badge tone="neutral">{tools.length} 个工具</Badge>
        </div>
        <div className="governance-toolbar">
          <div className="filter-pills">
            {["all", "data", "knowledge", "ontology", "visualization", "report"].map((v) => (
              <button
                type="button"
                className={filter === v ? "is-active" : ""}
                onClick={() => setFilter(v)}
                key={v}
              >
                {CATEGORY_LABELS[v]}
              </button>
            ))}
          </div>
          <Input
            aria-label="搜索 MCP 工具"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder="搜索工具名称或功能说明"
          />
        </div>
        <div className="mcp-tool-grid">
          {tools.map((t) => {
            const Icon = CATEGORY_ICONS[t.category as keyof typeof CATEGORY_ICONS] ?? Database;
            return (
              <Card className="mcp-tool-card" key={t.name}>
                <Icon size={17} aria-hidden="true" />
                <div>
                  <strong>{t.title}</strong>
                  <code>{t.name}</code>
                  <p>{t.description}</p>
                  <div className="agent-actions" style={{ marginTop: 8 }}>
                    <Badge tone={t.side_effect === "read" ? "success" : "warning"}>
                      {t.side_effect === "read" ? "只读安全" : "受控导出"}
                    </Badge>
                    <Button
                      type="button"
                      tone="secondary"
                      onClick={() => setExpanded(expanded === t.name ? "" : t.name)}
                    >
                      {expanded === t.name ? "收起参数" : "查看参数 Schema"}
                    </Button>
                  </div>
                  {expanded === t.name && (
                    t.input_fields.length ? (
                      <table style={{ marginTop: 10 }}>
                        <thead>
                          <tr>
                            <th>参数名</th>
                            <th>类型</th>
                            <th>必填</th>
                          </tr>
                        </thead>
                        <tbody>
                          {t.input_fields.map((f) => (
                            <tr key={f.name}>
                              <td><code>{f.name}</code></td>
                              <td>{f.type}</td>
                              <td>{f.required ? "是" : "否"}</td>
                            </tr>
                          ))}
                        </tbody>
                      </table>
                    ) : (
                      <p className="agent-empty" style={{ marginTop: 8 }}>该工具无需额外输入参数。</p>
                    )
                  )}
                </div>
              </Card>
            );
          })}
          {!tools.length && <p className="agent-empty">没有匹配当前筛选条件的内置工具。</p>}
        </div>
      </Card>

      <Card className="agent-panel">
        <div className="panel-heading">
          <div>
            <strong>外部受控 MCP Server</strong>
            <p>仅允许接入白名单 HTTP 地址或部署目录预定义的 stdio 工具服务。</p>
          </div>
          {!canManage && <Badge tone="neutral">仅管理员可配置</Badge>}
        </div>
        {canManage && (
          <form className="agent-inline-form server-form" onSubmit={(e) => void submit(e)}>
            <Input
              required
              aria-label="MCP 服务名称"
              placeholder="服务名称（如 ERP 外部网关）"
              disabled={submitting}
              value={form.name}
              onChange={(e) => setForm({ ...form, name: e.target.value })}
            />
            <Select
              aria-label="传输协议"
              disabled={submitting}
              value={form.transport}
              onChange={(e) => setForm({ ...form, transport: e.target.value })}
            >
              <option value="streamable_http">Streamable HTTP</option>
              <option value="stdio">预定义 stdio 目录</option>
            </Select>
            {form.transport === "stdio" ? (
              <Select
                aria-label="stdio 工具目录"
                disabled={submitting}
                value={form.stdio_catalog_key}
                onChange={(e) => setForm({ ...form, stdio_catalog_key: e.target.value })}
              >
                <option value="">选择预定义工具键</option>
                {(catalog?.stdio_catalog ?? []).map((v) => (
                  <option key={v.key} value={v.key}>
                    {v.key}
                  </option>
                ))}
              </Select>
            ) : (
              <Input
                required
                aria-label="MCP 受控地址"
                placeholder="http://approved-host/mcp"
                disabled={submitting}
                value={form.endpoint}
                onChange={(e) => setForm({ ...form, endpoint: e.target.value })}
              />
            )}
            <Input
              type="password"
              aria-label="鉴权令牌"
              placeholder="可选 Bearer Token"
              disabled={submitting}
              value={form.auth_token}
              onChange={(e) => setForm({ ...form, auth_token: e.target.value })}
            />
            <Button type="submit" loading={submitting} disabled={submitting}>
              添加服务
            </Button>
          </form>
        )}
        {servers.length ? (
          <div className="agent-memory-list">
            {servers.map((s) => {
              const healthy = s.status === "healthy" || s.status === "connected";
              return (
                <Card className="agent-server-card" key={s.id}>
                  <div>
                    <strong>{s.name}</strong>
                    <p>{s.endpoint || s.stdio_catalog_key}</p>
                    <div className="agent-actions" style={{ marginTop: 6 }}>
                      <Badge tone={healthy ? "success" : s.status === "failed" ? "danger" : "neutral"}>
                        {healthy ? "已连接" : s.status === "failed" ? "连接失败" : "未测试"}
                      </Badge>
                      <Badge tone="neutral">{s.discovered_tools.length} 个已发现工具</Badge>
                    </div>
                    {s.error_message && <p role="alert">{s.error_message}</p>}
                  </div>
                  {canManage && (
                    <div className="agent-actions">
                      <Button type="button" tone="secondary" onClick={() => void onTest(s.id)}>
                        测试连接
                      </Button>
                      <Button type="button" tone="secondary" onClick={() => void onToggle(s)}>
                        {s.enabled ? "停用" : "启用"}
                      </Button>
                      <Button type="button" tone="danger" onClick={() => onDelete(s)}>
                        删除
                      </Button>
                    </div>
                  )}
                </Card>
              );
            })}
          </div>
        ) : (
          <p className="agent-empty">
            {canManage
              ? "暂无外部 MCP Server。平台 7 个内置受控工具已就绪，如需接入外部业务工具请在上方填写白名单地址添加。"
              : "分析师可直接使用上方平台内置工具；如需接入外部 MCP Server，请联系组织管理员配置。"}
          </p>
        )}
      </Card>
    </section>
  );
}
