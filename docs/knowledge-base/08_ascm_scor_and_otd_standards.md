# ASCM SCOR DS 与准时交付率

本文是公开行业参考资料，按 ASCM 的 SCOR Digital Standard 整理指标定义。下文给出计算所需的证据，没有引用客户订单、实测绩效或行业目标值。[ASCM 绩效指标目录](https://scor.ascm.org/performance/introduction)

## RL.1.1 完美订单履约率

完美订单履约率（Perfect Order Fulfillment）按整张客户订单计数。逐行核验商品和数量、客户和地点及承诺交付时间、单据的完整准确及时性、交付品的状态。订单的每一行都符合这些条件，分子才加一。公式为 `完美订单数 / 纳入评价的订单总数 × 100%`。按时签收但货损的订单，仍属于履约缺陷。对四项通过率求平均无法还原整单结果。[ASCM RL.1.1](https://scor.ascm.org/performance/reliability/RL.1.1)

## OTD 准时交付率

OTD（On-Time Delivery）回答“是否按约定时间送达”。采用到期订单口径时，分母为统计期内承诺到期的有效订单数，分子为其中在客户认可的交付窗口内完成交付的订单数。保留原始承诺、经客户同意的变更记录、实际收货时间和约定时区。已逾期且仍未交付的订单留在该分母中。对于分批交付，先约定评价单位是整单、行还是批次。[ASCM 原始客户承诺日期指标 RL.2.2](https://scor.ascm.org/performance/reliability/RL.2.2)

本仓库的供应商采购演示口径采用“已交付采购订单”作分母，实际交付日期不晚于计划日期即计为准时。它用来评价已完成的采购交付。与到期口径或客户完美订单率并列展示时，应分别列出期间、分子、分母和逾期未交数量。分母为零时显示“无可评价订单”。[SupplyMind 演示指标口径](01_supply_chain_kpi_definitions.md)

## RS.1.1 客户订单履约周期

订单履约周期（Order Fulfillment Cycle Time）衡量响应速度，单位为天。逐单记录从接单到客户收货的经历时间，在已交付订单集合上计算平均值。若客户要求延后交货并据此核算净周期，另行保留客户要求的等待时长和依据。企业自身排队或延误应计入周期。[ASCM RS.1.1](https://scor.ascm.org/performance/responsiveness/RS.1.1) · [ASCM 等待时间定义 RS.3.97](https://scor.ascm.org/performance/responsiveness/RS.3.97)

## AM.1.1 现金周转周期

现金周转周期（Cash-to-Cash Cycle Time）以天表示经营资金占用。公式为 `库存周转天数 + 应收账款周转天数 − 应付账款周转天数`。三项须使用同一会计期间，并保留财务口径和取数来源。结果可为负值，例如企业先收到客户款项，随后才向供应商付款。[ASCM AM.1.1](https://scor.ascm.org/performance/assets/AM.1.1) · [ASCM 现金周转计算式](https://dcm.ascm.org/level1/cap_1/level2/cap_1.7/learnMore)
