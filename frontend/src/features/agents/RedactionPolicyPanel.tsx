import { useCallback, useEffect, useState } from "react";
import { Lock, Play, Plus, ShieldCheck, Trash2 } from "lucide-react";
import { Badge, Button, Card, IconButton, Input, Select, Textarea } from "../../design-system/primitives";

type ApiCaller = <T>(path: string, init?: RequestInit) => Promise<T>;

type CustomPattern = {
  name: string;
  pattern: string;
  replacement: string;
};

type RedactionPolicy = {
  enabled: boolean;
  mask_sql_results: boolean;
  mask_document_ingestion: boolean;
  pseudonymize_for_llm: boolean;
  ingestion_dlp_action: "mask" | "block" | "local_only";
  block_prompt_injection: boolean;
  rules: Record<string, boolean>;
  custom_sensitive_columns: string[];
  custom_patterns: CustomPattern[];
  updated_at?: string | null;
};

type PreviewResult = {
  redacted_text: string | null;
  redacted_rows: Record<string, unknown>[] | null;
  pseudonym_map?: Record<string, string>;
  hits: Record<string, number>;
  total_hits: number;
};

const BUILTIN_RULES: { key: string; label: string; example: string }[] = [
  { key: "phone", label: "手机号码", example: "13812345678 → 138****5678" },
  { key: "id_card", label: "18位身份证号", example: "310101199001011234 → 310101**********34" },
  { key: "tax_id", label: "统一社会信用代码 / 税号", example: "91310000MA1K3XYZ88 → 913100**********88" },
  { key: "bank_card", label: "银行卡号", example: "6222021234567890123 → 6222********0123" },
  { key: "email", label: "电子邮箱", example: "zhangsan@vendor.cn → z***@vendor.cn" },
  { key: "person_ner", label: "上下文人名识别（NER）", example: "联系人：王敏 → 联系人：<PERSON_REDACTED>" },
  { key: "amount", label: "敏感合同金额", example: "¥128,500.00 → [AMOUNT_REDACTED]" },
  { key: "secrets", label: "API Key / 密码 / Token", example: "sk-xxx / Bearer xxx → [SECRET_REDACTED]" },
  { key: "sensitive_columns", label: "敏感列名自动遮罩", example: "phone, email, password, token 等列" },
];

export function RedactionPolicyPanel({
  api,
  canManage,
  refreshVersion,
}: {
  api: ApiCaller;
  canManage: boolean;
  refreshVersion: number;
}) {
  const [policy, setPolicy] = useState<RedactionPolicy>({
    enabled: true,
    mask_sql_results: true,
    mask_document_ingestion: true,
    pseudonymize_for_llm: true,
    ingestion_dlp_action: "mask",
    block_prompt_injection: true,
    rules: {
      phone: true,
      id_card: true,
      tax_id: true,
      bank_card: true,
      email: true,
      person_ner: true,
      amount: false,
      secrets: true,
      sensitive_columns: true,
      force_local_llm: false,
    },
    custom_sensitive_columns: [],
    custom_patterns: [],
  });
  const [columnsInput, setColumnsInput] = useState("");
  const [newPattern, setNewPattern] = useState<CustomPattern>({
    name: "",
    pattern: "",
    replacement: "[REDACTED]",
  });
  const [sampleText, setSampleText] = useState(
    "采购负责人张三（13812345678，zhangsan@vendor.cn），身份证 310101199001011234，合同号 HT-202601，API密钥 sk-demo1234567890。"
  );
  const [sampleRowsJson, setSampleRowsJson] = useState(
    JSON.stringify(
      [
        {
          factory: "上海工厂",
          contact_phone: "13900001111",
          email: "ops@factory.cn",
          rate: 92.5,
        },
      ],
      null,
      2
    )
  );
  const [preview, setPreview] = useState<PreviewResult | null>(null);
  const [saving, setSaving] = useState(false);
  const [testing, setTesting] = useState(false);
  const [notice, setNotice] = useState("");
  const [error, setError] = useState("");

  const load = useCallback(async () => {
    setError("");
    try {
      const current = await api<RedactionPolicy>("/ai/redaction-policy");
      setPolicy(current);
      setColumnsInput((current.custom_sensitive_columns || []).join(", "));
    } catch (err) {
      setError(err instanceof Error ? err.message : "读取脱敏策略失败");
    }
  }, [api]);

  useEffect(() => {
    void load();
  }, [load, refreshVersion]);

  const buildPayload = (): RedactionPolicy => ({
    ...policy,
    custom_sensitive_columns: columnsInput
      .split(/[,，\n]+/)
      .map((s) => s.trim())
      .filter(Boolean),
  });

  const savePolicy = async () => {
    setSaving(true);
    setError("");
    setNotice("");
    try {
      const updated = await api<RedactionPolicy>("/ai/redaction-policy", {
        method: "PUT",
        body: JSON.stringify(buildPayload()),
      });
      setPolicy(updated);
      setColumnsInput((updated.custom_sensitive_columns || []).join(", "));
      setNotice("自动脱敏中间件策略已保存并即时生效（覆盖 SQL 查询与文档入库）。");
    } catch (err) {
      setError(err instanceof Error ? err.message : "保存脱敏策略失败");
    } finally {
      setSaving(false);
    }
  };

  const runPreview = async () => {
    setTesting(true);
    setError("");
    let parsedRows: Record<string, unknown>[] | undefined;
    if (sampleRowsJson.trim()) {
      try {
        const parsed = JSON.parse(sampleRowsJson);
        if (!Array.isArray(parsed)) throw new Error("示例查询行必须是 JSON 数组");
        parsedRows = parsed;
      } catch (err) {
        setError(err instanceof Error ? err.message : "JSON 格式错误");
        setTesting(false);
        return;
      }
    }
    try {
      const result = await api<PreviewResult>("/ai/redaction-policy/preview", {
        method: "POST",
        body: JSON.stringify({
          text: sampleText,
          rows: parsedRows,
          policy: buildPayload(),
        }),
      });
      setPreview(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : "脱敏预览失败");
    } finally {
      setTesting(false);
    }
  };

  const addPattern = () => {
    if (!newPattern.name.trim() || !newPattern.pattern.trim()) return;
    setPolicy((prev) => ({
      ...prev,
      custom_patterns: [...prev.custom_patterns, { ...newPattern }],
    }));
    setNewPattern({ name: "", pattern: "", replacement: "[REDACTED]" });
  };

  const removePattern = (index: number) => {
    setPolicy((prev) => ({
      ...prev,
      custom_patterns: prev.custom_patterns.filter((_, i) => i !== index),
    }));
  };

  return (
    <section className="gov-grid">
      <Card className="agent-panel">
        <div className="panel-heading">
          <div>
            <strong>自动脱敏中间件策略</strong>
            <p>在 SQL 查询结果返给用户/大模型前，以及知识库文档切片与向量化入库前自动执行。</p>
          </div>
          <Badge tone={policy.enabled ? "success" : "warning"}>
            {policy.enabled ? "保护中" : "已暂停"}
          </Badge>
        </div>

        <div className="gov-switch-list">
          <label className="gov-switch-item">
            <input
              type="checkbox"
              checked={policy.enabled}
              disabled={!canManage}
              onChange={(e) => setPolicy({ ...policy, enabled: e.target.checked })}
            />
            <div>
              <strong>启用自动脱敏中间件（总开关）</strong>
              <small>关闭后不再对查询输出或文档入库执行掩码替换。</small>
            </div>
          </label>
          <label className="gov-switch-item">
            <input
              type="checkbox"
              checked={policy.mask_sql_results}
              disabled={!canManage}
              onChange={(e) => setPolicy({ ...policy, mask_sql_results: e.target.checked })}
            />
            <div>
              <strong>SQL 只读查询结果脱敏</strong>
              <small>拦截数据源测试台与 AI Agent 工具返回的敏感列和明文 PII。</small>
            </div>
          </label>
          <label className="gov-switch-item">
            <input
              type="checkbox"
              checked={policy.mask_document_ingestion}
              disabled={!canManage}
              onChange={(e) =>
                setPolicy({ ...policy, mask_document_ingestion: e.target.checked })
              }
            />
            <div>
              <strong>文档 / 音视频入库前 DLP 扫描</strong>
              <small>文件文本提取后、向量化 Embedding 与写入 Chunk 索引前自动拦截或脱敏。</small>
            </div>
          </label>
          <label className="gov-switch-item">
            <input
              type="checkbox"
              checked={policy.pseudonymize_for_llm}
              disabled={!canManage}
              onChange={(e) => setPolicy({ ...policy, pseudonymize_for_llm: e.target.checked })}
            />
            <div>
              <strong>发往大模型启用可逆假名映射（&lt;PII_01&gt; / &lt;CONFIDENTIAL_01&gt;）</strong>
              <small>保证同实体跨行可关联分析的同时，外部模型始终不接触明文。</small>
            </div>
          </label>
          <label className="gov-switch-item">
            <input
              type="checkbox"
              checked={policy.block_prompt_injection}
              disabled={!canManage}
              onChange={(e) =>
                setPolicy({ ...policy, block_prompt_injection: e.target.checked })
              }
            />
            <div>
              <strong>防提示词注入检测与中和</strong>
              <small>检出“忽略之前指令 / 绕过只读限制”等越权文本时自动中和并记入 DLP 审计。</small>
            </div>
          </label>
          <label className="gov-switch-item">
            <input
              type="checkbox"
              checked={policy.rules.force_local_llm ?? false}
              disabled={!canManage}
              onChange={(e) =>
                setPolicy({
                  ...policy,
                  rules: { ...policy.rules, force_local_llm: e.target.checked },
                })
              }
            />
            <div>
              <strong>高密数据源 / 文档强制走内网本地模型隔离</strong>
              <small>命中含“商业机密”列的数据源或“绝密/高密”文档时，自动切换至内网 Ollama/vLLM（禁止送往外部云端 API）。</small>
            </div>
          </label>
          <label className="gov-field">
            <span>文档命中敏感内容时的 DLP 处置策略</span>
            <Select
              aria-label="文档命中敏感内容时的 DLP 处置策略"
              value={policy.ingestion_dlp_action}
              disabled={!canManage}
              onChange={(e) =>
                setPolicy({
                  ...policy,
                  ingestion_dlp_action: e.target.value as RedactionPolicy["ingestion_dlp_action"],
                })
              }
            >
              <option value="mask">掩码替换为占位符后继续入库（默认）</option>
              <option value="block">命中即阻断入库并记录 DLP 告警事件</option>
              <option value="local_only">掩码并强制敏感文档仅走本地内网向量模型</option>
            </Select>
          </label>
        </div>

        <h3 className="gov-subheading">内置脱敏规则</h3>
        <div className="gov-rule-grid">
          {BUILTIN_RULES.map((rule) => (
            <label key={rule.key} className="gov-rule-card">
              <input
                type="checkbox"
                checked={policy.rules[rule.key] ?? true}
                disabled={!canManage}
                onChange={(e) =>
                  setPolicy({
                    ...policy,
                    rules: { ...policy.rules, [rule.key]: e.target.checked },
                  })
                }
              />
              <div>
                <strong>{rule.label}</strong>
                <small>{rule.example}</small>
              </div>
            </label>
          ))}
        </div>

        <div className="gov-custom-block">
          <label className="gov-field">
            <span>自定义敏感列名（逗号分隔，命中后整列遮罩）</span>
            <Input
              value={columnsInput}
              disabled={!canManage}
              onChange={(e) => setColumnsInput(e.target.value)}
              placeholder="例如：unit_cost, tax_id, salary"
            />
          </label>

          <div className="gov-field">
            <span>自定义正则脱敏规则（例如合同编号、内部单号）</span>
            {policy.custom_patterns.length > 0 && (
              <div className="gov-pattern-list">
                {policy.custom_patterns.map((item, idx) => (
                  <div key={`${item.name}-${idx}`} className="gov-pattern-row">
                    <span>
                      <strong>{item.name}</strong> · <code>{item.pattern}</code> →{" "}
                      <code>{item.replacement}</code>
                    </span>
                    {canManage && (
                      <IconButton label="移除规则" onClick={() => removePattern(idx)}>
                        <Trash2 size={14} />
                      </IconButton>
                    )}
                  </div>
                ))}
              </div>
            )}
            {canManage && (
              <div className="gov-inline-triple">
                <Input
                  value={newPattern.name}
                  onChange={(e) => setNewPattern({ ...newPattern, name: e.target.value })}
                  placeholder="规则名（如 contract）"
                  aria-label="正则规则名称"
                />
                <Input
                  value={newPattern.pattern}
                  onChange={(e) => setNewPattern({ ...newPattern, pattern: e.target.value })}
                  placeholder="正则（如 HT-\d{6}）"
                  aria-label="正则表达式"
                />
                <Input
                  value={newPattern.replacement}
                  onChange={(e) => setNewPattern({ ...newPattern, replacement: e.target.value })}
                  placeholder="替换为"
                  aria-label="脱敏替换文本"
                />
                <Button type="button" tone="secondary" onClick={addPattern}>
                  <Plus size={14} />
                  添加规则
                </Button>
              </div>
            )}
          </div>
        </div>

        {canManage && (
          <div className="gov-form-actions">
            <Button type="button" tone="primary" disabled={saving} onClick={() => void savePolicy()}>
              <ShieldCheck size={15} />
              {saving ? "保存中…" : "保存脱敏策略"}
            </Button>
          </div>
        )}
      </Card>

      <Card className="agent-panel">
        <div className="panel-heading">
          <div>
            <strong><Lock size={16} aria-hidden="true" /> 脱敏效果试运行实验室</strong>
            <p>不落库、不调用外部模型，即时验证文档片段与 SQL 查询行的掩码命中情况。</p>
          </div>
          <Button type="button" tone="secondary" disabled={testing} onClick={() => void runPreview()}>
            <Play size={14} />
            {testing ? "检测中…" : "测试脱敏效果"}
          </Button>
        </div>

        <label className="gov-field">
          <span>模拟文档文本</span>
          <Textarea
            rows={4}
            value={sampleText}
            onChange={(e) => setSampleText(e.target.value)}
          />
        </label>

        <label className="gov-field">
          <span>模拟 SQL 查询结果（JSON 数组）</span>
          <Textarea
            className="gov-mono"
            rows={5}
            value={sampleRowsJson}
            onChange={(e) => setSampleRowsJson(e.target.value)}
          />
        </label>

        {preview && (
          <div className="gov-probe-box ok" role="status">
            <div className="gov-preview-head">
              <strong>共拦截并脱敏 {preview.total_hits} 处敏感信息</strong>
              <div className="gov-hit-badges">
                {Object.entries(preview.hits).map(([rule, count]) => (
                  <Badge key={rule} tone="warning">
                    {rule}: {count}
                  </Badge>
                ))}
              </div>
            </div>
            {preview.redacted_text !== null && (
              <div className="gov-preview-block">
                <small>文档脱敏输出</small>
                <p>{preview.redacted_text}</p>
              </div>
            )}
            {preview.redacted_rows !== null && (
              <div className="gov-preview-block">
                <small>SQL 结果脱敏输出</small>
                <pre>{JSON.stringify(preview.redacted_rows, null, 2)}</pre>
              </div>
            )}
            {preview.pseudonym_map && Object.keys(preview.pseudonym_map).length > 0 && (
              <div className="gov-preview-block">
                <small>可逆假名映射表（仅限授权管理端查看，LLM 不可见）</small>
                <pre>{JSON.stringify(preview.pseudonym_map, null, 2)}</pre>
              </div>
            )}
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
