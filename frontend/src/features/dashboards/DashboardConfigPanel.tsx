import { useEffect, useState } from "react";
type Props = { config: { refresh_interval_seconds: number; visible_widgets: string[] }; onSave: (seconds: number, widgets: string[]) => Promise<void> };
const widgets = [["delivery", "采购交付"], ["production", "生产达成"], ["inventory", "库存健康"], ["quality", "质量合格"], ["fulfillment", "订单履约"], ["retail", "真实交易经营"], ["trend", "生产趋势"], ["factories", "工厂排行"], ["suppliers", "供应商排行"], ["anomalies", "异常清单"]] as const;
const allKeys = widgets.map(([key]) => key);

export function DashboardConfigPanel({ config, onSave }: Props) {
  const [saving, setSaving] = useState(false);
  const [selected, setSelected] = useState<string[]>(() => config.visible_widgets.length ? [...config.visible_widgets] : allKeys);
  const isDefaultAll = config.visible_widgets.length === 0;
  useEffect(() => {
    setSelected(config.visible_widgets.length ? [...config.visible_widgets] : allKeys);
  }, [config.visible_widgets]);
  const toggle = (key: string) => setSelected((current) => current.includes(key) ? current.filter((item) => item !== key) : [...current, key]);
  const empty = selected.length === 0;
  return <form className="dashboard-config-panel" onSubmit={(event) => { event.preventDefault(); if (empty) return; const form = new FormData(event.currentTarget); setSaving(true); void onSave(Number(form.get("refresh") || 300), widgets.map(([key]) => key).filter((key) => selected.includes(key))).finally(() => setSaving(false)); }}>
    <div className="panel-heading"><div><h3>大屏组件配置</h3><p>保存后仅影响当前组织的指标显隐和刷新周期。</p></div></div>
    {isDefaultAll && <p className="form-notice" role="status">当前为默认配置：展示全部组件。取消勾选并保存后仅展示所选组件。</p>}
    <label>刷新周期<select name="refresh" defaultValue={String(config.refresh_interval_seconds)}><option value="60">每 1 分钟</option><option value="300">每 5 分钟</option><option value="900">每 15 分钟</option><option value="3600">每小时</option></select></label>
    {(["运营指标", "趋势与明细"] as const).map((group, index) =>
      <fieldset className="dashboard-widget-group" key={group}>
        <legend>{group}</legend><div className="dashboard-widget-grid">
          {(index === 0 ? widgets.slice(0, 5) : widgets.slice(5)).map(([key, label]) =>
            <label key={key}><input type="checkbox" name={key} checked={selected.includes(key)} onChange={() => toggle(key)} />{label}</label>)}
        </div>
      </fieldset>)}
    <p className="dashboard-widget-status" role={empty ? "alert" : "status"}>
      {empty ? "请至少选择一个组件；未配置时默认展示全部组件。" : `已选择 ${selected.length} / ${widgets.length} 个组件。`}
    </p>
    <button className="primary-button" disabled={saving || empty}>{saving ? "保存中..." : "保存大屏配置"}</button>
  </form>;
}
