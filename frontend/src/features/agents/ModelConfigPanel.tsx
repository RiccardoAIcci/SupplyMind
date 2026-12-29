import { useCallback, useEffect, useState, type FormEvent } from "react";
import { Check, Cpu, Play, Plus, RefreshCw, RotateCcw, Trash2 } from "lucide-react";
import { Badge, Button, Card, IconButton, Input, Select } from "../../design-system/primitives";

type ApiCaller = <T>(path: string, init?: RequestInit) => Promise<T>;

type ProviderId =
  | "ollama"
  | "openai"
  | "deepseek"
  | "dashscope"
  | "zhipu"
  | "volcengine"
  | "litellm"
  | "custom";

type ProviderPreset = {
  id: ProviderId;
  label: string;
  description: string;
  chat_base_url: string;
  chat_model: string;
  embedding_base_url: string;
  embedding_model: string;
  embedding_dimension: number;
  requires_api_key: boolean;
};

type ModelConfig = {
  id: string;
  name: string;
  provider: ProviderId;
  chat_base_url: string | null;
  chat_model: string | null;
  chat_reasoning_effort: string;
  router_model: string | null;
  answer_model: string | null;
  embedding_base_url: string | null;
  embedding_model: string | null;
  embedding_dimension: number;
  rerank_base_url: string | null;
  rerank_model: string | null;
  is_active: boolean;
  has_chat_api_key: boolean;
  chat_api_key_masked: string | null;
  has_embedding_api_key: boolean;
  embedding_api_key_masked: string | null;
  has_rerank_api_key: boolean;
  rerank_api_key_masked: string | null;
  last_test_status: string | null;
  last_tested_at: string | null;
  last_test_message: string | null;
};

type ModelConfigListResponse = {
  active_source: "database" | "environment";
  environment_summary: {
    chat_configured: boolean;
    chat_base_url: string;
    chat_model: string;
    embedding_configured: boolean;
    embedding_base_url: string;
    embedding_model: string;
    embedding_dimension: number;
  };
  configs: ModelConfig[];
};

type EndpointProbeResult = {
  configured: boolean;
  ok: boolean | null;
  latency_ms: number | null;
  model: string | null;
  detail: string;
  detected_dimension: number | null;
};

type ConnectivityResult = {
  ok: boolean;
  summary: string;
  chat: EndpointProbeResult;
  embedding: EndpointProbeResult;
  rerank: EndpointProbeResult;
};

type FormState = {
  editingId: string | null;
  name: string;
  provider: ProviderId;
  chat_base_url: string;
  chat_model: string;
  chat_api_key: string;
  chat_reasoning_effort: string;
  router_model: string;
  answer_model: string;
  embedding_base_url: string;
  embedding_model: string;
  embedding_api_key: string;
  embedding_dimension: number;
  rerank_base_url: string;
  rerank_model: string;
  rerank_api_key: string;
};

const emptyForm: FormState = {
  editingId: null,
  name: "Ollama 本地模型",
  provider: "ollama",
  chat_base_url: "http://host.docker.internal:11434/v1",
  chat_model: "qwen3.5:4b",
  chat_api_key: "",
  chat_reasoning_effort: "none",
  router_model: "",
  answer_model: "",
  embedding_base_url: "http://host.docker.internal:11434/v1",
  embedding_model: "qwen3-embedding:0.6b",
  embedding_api_key: "",
  embedding_dimension: 1024,
  rerank_base_url: "",
  rerank_model: "",
  rerank_api_key: "",
};

export function ModelConfigPanel({
  api,
  canManage,
  refreshVersion,
}: {
  api: ApiCaller;
  canManage: boolean;
  refreshVersion: number;
}) {
  const [presets, setPresets] = useState<ProviderPreset[]>([]);
  const [data, setData] = useState<ModelConfigListResponse | null>(null);
  const [form, setForm] = useState<FormState>(emptyForm);
  const [testing, setTesting] = useState(false);
  const [saving, setSaving] = useState(false);
  const [probe, setProbe] = useState<ConnectivityResult | null>(null);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setError("");
    const presetList = await api<ProviderPreset[]>("/ai/provider-presets").catch(() => []);
    setPresets(presetList);
    if (!canManage) return;
    try {
      const response = await api<ModelConfigListResponse>("/ai/model-configs");
      setData(response);
    } catch (err) {
      setError(err instanceof Error ? err.message : "读取模型配置失败");
    }
  }, [api, canManage]);

  useEffect(() => {
    void load();
  }, [load, refreshVersion]);

  const applyPreset = (providerId: ProviderId) => {
    const preset = presets.find((item) => item.id === providerId);
    if (!preset) {
      setForm((prev) => ({ ...prev, provider: providerId }));
      return;
    }
    setForm((prev) => ({
      ...prev,
      provider: providerId,
      name: prev.editingId ? prev.name : preset.label.split("（")[0],
      chat_base_url: preset.chat_base_url,
      chat_model: preset.chat_model,
      embedding_base_url: preset.embedding_base_url,
      embedding_model: preset.embedding_model,
      embedding_dimension: preset.embedding_dimension,
      chat_reasoning_effort: providerId === "ollama" ? "none" : "",
    }));
    setProbe(null);
  };

  const editConfig = (cfg: ModelConfig) => {
    setForm({
      editingId: cfg.id,
      name: cfg.name,
      provider: cfg.provider,
      chat_base_url: cfg.chat_base_url || "",
      chat_model: cfg.chat_model || "",
      chat_api_key: "",
      chat_reasoning_effort: cfg.chat_reasoning_effort || "",
      router_model: cfg.router_model || "",
      answer_model: cfg.answer_model || "",
      embedding_base_url: cfg.embedding_base_url || "",
      embedding_model: cfg.embedding_model || "",
      embedding_api_key: "",
      embedding_dimension: cfg.embedding_dimension || 1024,
      rerank_base_url: cfg.rerank_base_url || "",
      rerank_model: cfg.rerank_model || "",
      rerank_api_key: "",
    });
    setProbe(null);
    setNotice(`正在编辑「${cfg.name}」（API Key 留空则保持已加密保存的密钥）`);
  };

  const runTest = async (configId?: string) => {
    setProbe(null);
    setNotice("");
    if (!configId && !form.chat_base_url.trim() && !form.embedding_base_url.trim() && !form.rerank_base_url.trim()) {
      setError("请先填写对话、向量或重排模型的 Base URL，或选择上方厂商预设。");
      return;
    }
    setTesting(true);
    setError("");
    try {
      const payload = configId
        ? { config_id: configId }
        : {
            config_id: form.editingId || undefined,
            provider: form.provider,
            chat_base_url: form.chat_base_url || undefined,
            chat_model: form.chat_model || undefined,
            chat_api_key: form.chat_api_key || undefined,
            chat_reasoning_effort: form.chat_reasoning_effort,
            embedding_base_url: form.embedding_base_url || undefined,
            embedding_model: form.embedding_model || undefined,
            embedding_api_key: form.embedding_api_key || undefined,
            embedding_dimension: Number(form.embedding_dimension) || 1024,
            rerank_base_url: form.rerank_base_url || undefined,
            rerank_model: form.rerank_model || undefined,
            rerank_api_key: form.rerank_api_key || undefined,
          };
      const result = await api<ConnectivityResult>("/ai/model-configs/test", {
        method: "POST",
        body: JSON.stringify(payload),
      });
      setProbe(result);
      if (configId) await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "连通性测试失败");
    } finally {
      setTesting(false);
    }
  };

  const saveConfig = async (event: FormEvent, activateAfterSave: boolean) => {
    event.preventDefault();
    setSaving(true);
    setError("");
    setNotice("");
    try {
      if (form.editingId) {
        const body: Record<string, unknown> = {
          name: form.name,
          provider: form.provider,
          chat_base_url: form.chat_base_url,
          chat_model: form.chat_model,
          chat_reasoning_effort: form.chat_reasoning_effort,
          router_model: form.router_model || null,
          answer_model: form.answer_model || null,
          embedding_base_url: form.embedding_base_url,
          embedding_model: form.embedding_model,
          embedding_dimension: Number(form.embedding_dimension) || 1024,
          rerank_base_url: form.rerank_base_url || null,
          rerank_model: form.rerank_model || null,
        };
        if (form.chat_api_key.trim()) body.chat_api_key = form.chat_api_key.trim();
        if (form.embedding_api_key.trim()) body.embedding_api_key = form.embedding_api_key.trim();
        if (form.rerank_api_key.trim()) body.rerank_api_key = form.rerank_api_key.trim();
        await api<ModelConfig>(`/ai/model-configs/${form.editingId}`, {
          method: "PATCH",
          body: JSON.stringify(body),
        });
        if (activateAfterSave) {
          await api(`/ai/model-configs/${form.editingId}/activate`, { method: "POST" });
        }
        setNotice(activateAfterSave ? "模型配置已更新并启用。" : "模型配置已更新。");
      } else {
        await api<ModelConfig>("/ai/model-configs", {
          method: "POST",
          body: JSON.stringify({
            name: form.name,
            provider: form.provider,
            chat_base_url: form.chat_base_url || null,
            chat_model: form.chat_model || null,
            chat_api_key: form.chat_api_key.trim() || null,
            chat_reasoning_effort: form.chat_reasoning_effort,
            router_model: form.router_model.trim() || null,
            answer_model: form.answer_model.trim() || null,
            embedding_base_url: form.embedding_base_url || null,
            embedding_model: form.embedding_model || null,
            embedding_api_key: form.embedding_api_key.trim() || null,
            embedding_dimension: Number(form.embedding_dimension) || 1024,
            rerank_base_url: form.rerank_base_url.trim() || null,
            rerank_model: form.rerank_model.trim() || null,
            rerank_api_key: form.rerank_api_key.trim() || null,
            activate: activateAfterSave,
          }),
        });
        setNotice(activateAfterSave ? "模型接入已保存并立即生效。" : "模型配置已保存。");
      }
      setForm(emptyForm);
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存模型配置失败");
    } finally {
      setSaving(false);
    }
  };

  const activateConfig = async (configId: string) => {
    setError("");
    try {
      await api(`/ai/model-configs/${configId}/activate`, { method: "POST" });
      setNotice("已切换当前组织生效大模型配置。");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "切换启用配置失败");
    }
  };

  const revertToEnv = async () => {
    setError("");
    try {
      await api("/ai/model-configs/use-environment", { method: "POST" });
      setNotice("已恢复使用系统部署默认模型配置（.env）。");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "恢复系统默认失败");
    }
  };

  const deleteConfig = async (configId: string) => {
    setError("");
    try {
      await api(`/ai/model-configs/${configId}`, { method: "DELETE" });
      if (form.editingId === configId) setForm(emptyForm);
      setNotice("模型配置已删除。");
      await load();
    } catch (err) {
      setError(err instanceof Error ? err.message : "删除失败");
    }
  };

  if (!canManage) {
    return (
      <Card className="agent-panel">
        <div className="panel-heading">
          <div>
            <strong>大模型接入配置</strong>
            <p>支持接通 DeepSeek、阿里云百炼、智谱 GLM、火山方舟、OpenAI、Ollama 与 LiteLLM 网关。</p>
          </div>
          <Badge tone="neutral">需要管理员权限</Badge>
        </div>
        <p className="agent-empty">
          当前账号为分析师角色，仅组织管理员或平台管理员可管理模型端点与 API 密钥。
        </p>
      </Card>
    );
  }

  return (
    <section className="gov-grid">
      <Card className="agent-panel gov-full">
        <div className="panel-heading">
          <div>
            <strong>模型运行状态与接入切换</strong>
            <p>
              {data?.active_source === "database"
                ? "当前组织已启用可视化配置的专属模型方案（API Key 经 Fernet 加密存库）。"
                : `当前回退系统环境变量默认模型：${data?.environment_summary.chat_model || "未配置"} / ${data?.environment_summary.embedding_model || "未配置向量模型"}。`}
            </p>
          </div>
          <div className="agent-actions">
            <Badge tone={data?.active_source === "database" ? "success" : "neutral"}>
              {data?.active_source === "database" ? "组织配置生效中" : "系统默认 (.env)"}
            </Badge>
            {data?.active_source === "database" && (
              <Button tone="secondary" onClick={() => void revertToEnv()}>
                <RotateCcw size={14} />
                恢复系统默认
              </Button>
            )}
          </div>
        </div>

        {data?.configs.length ? (
          <div className="gov-config-list">
            {data.configs.map((cfg) => (
              <Card key={cfg.id} className={`gov-config-card ${cfg.is_active ? "active" : ""}`}>
                <div className="gov-config-main">
                  <div className="gov-config-title">
                    <Cpu size={16} aria-hidden="true" />
                    <strong>{cfg.name}</strong>
                    <Badge tone="neutral">{cfg.provider}</Badge>
                    {cfg.is_active && <Badge tone="success">当前生效</Badge>}
                    {cfg.last_test_status && (
                      <Badge tone={cfg.last_test_status === "passed" ? "success" : "danger"}>
                        {cfg.last_test_status === "passed" ? "连通通过" : "测试异常"}
                      </Badge>
                    )}
                  </div>
                  <p className="gov-config-meta">
                    Chat: <code>{cfg.chat_model || "—"}</code> ({cfg.chat_base_url || "未填"}) · Embedding:{" "}
                    <code>{cfg.embedding_model || "—"}</code> ({cfg.embedding_dimension} 维)
                    {cfg.chat_api_key_masked ? ` · Key ${cfg.chat_api_key_masked}` : ""}
                  </p>
                  {cfg.last_test_message && (
                    <small className="gov-test-hint">{cfg.last_test_message}</small>
                  )}
                </div>
                <div className="agent-actions">
                  {!cfg.is_active && (
                    <Button tone="primary" onClick={() => void activateConfig(cfg.id)}>
                      <Check size={14} />
                      启用
                    </Button>
                  )}
                  <Button
                    tone="secondary"
                    disabled={testing}
                    onClick={() => void runTest(cfg.id)}
                  >
                    <Play size={14} />
                    测试连通
                  </Button>
                  <Button tone="secondary" onClick={() => editConfig(cfg)}>
                    编辑
                  </Button>
                  <IconButton label="删除模型配置" onClick={() => void deleteConfig(cfg.id)}>
                    <Trash2 size={15} />
                  </IconButton>
                </div>
              </Card>
            ))}
          </div>
        ) : (
          <p className="agent-empty">
            尚未保存组织专属模型配置，可在下方选择任意厂商快速接入并测试连通性。
          </p>
        )}
      </Card>

      <Card className="agent-panel gov-full">
        <div className="panel-heading">
          <div>
            <strong>{form.editingId ? "编辑模型接入" : "新增厂商大模型接入"}</strong>
            <p>点击预设厂商即可自动填充推荐端点与模型，填好 API Key 后可先一键验证再启用。</p>
          </div>
          {form.editingId && (
            <Button
              tone="secondary"
              onClick={() => {
                setForm(emptyForm);
                setNotice("");
              }}
            >
              取消编辑
            </Button>
          )}
        </div>

        <div className="gov-preset-grid" role="group" aria-label="选择大模型厂商">
          {presets.map((preset) => (
            <button
              key={preset.id}
              type="button"
              className={`gov-preset-chip ${form.provider === preset.id ? "selected" : ""}`}
              onClick={() => applyPreset(preset.id)}
            >
              <strong>{preset.label}</strong>
              <small>{preset.description}</small>
            </button>
          ))}
        </div>

        <form className="gov-form" onSubmit={(e) => void saveConfig(e, true)}>
          <div className="gov-form-grid">
            <label className="gov-field">
              <span>配置名称</span>
              <Input
                value={form.name}
                onChange={(e) => setForm({ ...form, name: e.target.value })}
                placeholder="例如：DeepSeek 生产分析"
                required
              />
            </label>
            <label className="gov-field">
              <span>厂商标识</span>
              <Select
                aria-label="厂商标识"
                value={form.provider}
                onChange={(e) => applyPreset(e.target.value as ProviderId)}
              >
                {presets.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.label}
                  </option>
                ))}
              </Select>
            </label>

            <label className="gov-field">
              <span>对话模型 Base URL（OpenAI 兼容 /v1）</span>
              <Input
                value={form.chat_base_url}
                onChange={(e) => setForm({ ...form, chat_base_url: e.target.value })}
                placeholder="https://api.deepseek.com/v1"
              />
            </label>
            <label className="gov-field">
              <span>对话模型名称（Chat Model）</span>
              <Input
                value={form.chat_model}
                onChange={(e) => setForm({ ...form, chat_model: e.target.value })}
                placeholder="deepseek-chat / qwen-plus / gpt-4.1-mini"
              />
            </label>
            <label className="gov-field">
              <span>Chat API Key（加密存储）</span>
              <Input
                type="password"
                value={form.chat_api_key}
                onChange={(e) => setForm({ ...form, chat_api_key: e.target.value })}
                placeholder={form.editingId ? "留空则保留原加密密钥" : "sk-...（Ollama 本地可留空）"}
              />
            </label>
            <label className="gov-field">
              <span>思考模式参数（可选 reasoning_effort）</span>
              <Input
                value={form.chat_reasoning_effort}
                onChange={(e) => setForm({ ...form, chat_reasoning_effort: e.target.value })}
                placeholder="none / low / medium（默认留空）"
              />
            </label>

            <label className="gov-field">
              <span>向量模型 Base URL（Embedding）</span>
              <Input
                value={form.embedding_base_url}
                onChange={(e) => setForm({ ...form, embedding_base_url: e.target.value })}
                placeholder="http://host.docker.internal:11434/v1"
              />
            </label>
            <label className="gov-field">
              <span>向量模型名称 &amp; 维度</span>
              <div className="gov-inline-pair">
                <Input
                  value={form.embedding_model}
                  onChange={(e) => setForm({ ...form, embedding_model: e.target.value })}
                  placeholder="qwen3-embedding:0.6b"
                />
                <Input
                  type="number"
                  min={64}
                  max={8192}
                  value={form.embedding_dimension}
                  onChange={(e) =>
                    setForm({ ...form, embedding_dimension: Number(e.target.value) || 1024 })
                  }
                  aria-label="向量维度"
                />
              </div>
            </label>
            <label className="gov-field">
              <span>Embedding API Key（留空则复用 Chat Key）</span>
              <Input
                type="password"
                value={form.embedding_api_key}
                onChange={(e) => setForm({ ...form, embedding_api_key: e.target.value })}
                placeholder="可选独立向量密钥"
              />
            </label>
            <label className="gov-field">
              <span>可选独立路由 / 总结模型</span>
              <div className="gov-inline-equal">
                <Input
                  value={form.router_model}
                  onChange={(e) => setForm({ ...form, router_model: e.target.value })}
                  placeholder="Router 模型（可选）"
                  aria-label="Router 模型"
                />
                <Input
                  value={form.answer_model}
                  onChange={(e) => setForm({ ...form, answer_model: e.target.value })}
                  placeholder="Answer 模型（可选）"
                  aria-label="Answer 模型"
                />
              </div>
            </label>
          </div>

          <details className="gov-advanced">
            <summary>
              高级选项：独立重排模型（Rerank，可选）
              {(form.rerank_base_url.trim() || form.rerank_model.trim()) && <> <Badge tone="neutral">已配置</Badge></>}
            </summary>
            <div className="gov-form-grid">
              <label className="gov-field">
                <span>Rerank Base URL</span>
                <Input
                  value={form.rerank_base_url}
                  onChange={(e) => setForm({ ...form, rerank_base_url: e.target.value })}
                  placeholder="例如：https://api.jina.ai/v1（留空则回退 LLM/RRF）"
                />
              </label>
              <label className="gov-field">
                <span>Rerank 模型名称</span>
                <Input
                  value={form.rerank_model}
                  onChange={(e) => setForm({ ...form, rerank_model: e.target.value })}
                  placeholder="bge-reranker-v2-m3"
                />
              </label>
              <label className="gov-field">
                <span>Rerank API Key（可选）</span>
                <Input
                  type="password"
                  value={form.rerank_api_key}
                  onChange={(e) => setForm({ ...form, rerank_api_key: e.target.value })}
                  placeholder={form.editingId ? "留空则保留原加密密钥" : "可选独立重排密钥"}
                />
              </label>
            </div>
          </details>

          <div className="gov-form-actions">
            <Button type="button" tone="secondary" disabled={testing} onClick={() => void runTest()}>
              <RefreshCw size={15} className={testing ? "spin-icon" : undefined} />
              {testing ? "正在并发探测…" : "测试连接"}
            </Button>
            <Button
              type="button"
              tone="secondary"
              disabled={saving}
              onClick={(e) => void saveConfig(e, false)}
            >
              <Plus size={15} />
              仅保存
            </Button>
            <Button type="submit" tone="primary" disabled={saving}>
              <Check size={15} />
              {saving ? "保存中…" : "保存并启用"}
            </Button>
          </div>
        </form>

        {testing && !probe && (
          <div className="gov-probe-box testing" role="status">
            <strong>正在并发探测对话、向量与重排端点连通性…</strong>
            <small className="gov-test-hint">首次加载本地 Ollama 模型或访问云端 API 可能需要数秒，请稍候。</small>
          </div>
        )}

        {probe && (
          <div className={`gov-probe-box ${probe.ok ? "ok" : "fail"}`} role="status">
            <strong>{probe.ok ? "连通测试通过" : "连通测试未通过"}：{probe.summary}</strong>
            <div className="gov-probe-items">
              <div>
                <span>对话模型</span>
                <Badge tone={probe.chat.ok ? "success" : probe.chat.configured ? "danger" : "neutral"}>
                  {probe.chat.configured ? (probe.chat.ok ? `${probe.chat.latency_ms} ms` : "失败") : "未配置"}
                </Badge>
                <small>{probe.chat.detail}</small>
              </div>
              <div>
                <span>向量模型</span>
                <Badge
                  tone={probe.embedding.ok ? "success" : probe.embedding.configured ? "danger" : "neutral"}
                >
                  {probe.embedding.configured
                    ? probe.embedding.ok
                      ? `${probe.embedding.latency_ms} ms · ${probe.embedding.detected_dimension}D`
                      : "校验异常"
                    : "未配置"}
                </Badge>
                <small>{probe.embedding.detail}</small>
              </div>
              <div>
                <span>重排模型</span>
                <Badge
                  tone={probe.rerank.ok ? "success" : probe.rerank.configured ? "danger" : "neutral"}
                >
                  {probe.rerank.configured ? (probe.rerank.ok ? `${probe.rerank.latency_ms} ms` : "失败") : "回退 LLM/RRF"}
                </Badge>
                <small>{probe.rerank.detail}</small>
              </div>
            </div>
          </div>
        )}

        {error && (
          <p className="agent-notice agent-notice-error" role="alert">
            {error}
          </p>
        )}
        {notice && (
          <p className="agent-notice" role="status">
            {notice}
          </p>
        )}
      </Card>
    </section>
  );
}
