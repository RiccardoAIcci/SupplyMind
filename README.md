# SupplyMind：面向企业供应链场景的多智能体分析平台

SupplyMind 是一个面向制造业的多智能体供应链分析工作台，支持采购履约、库存风险和生产质量分析。

## 为什么做这个项目

一次交付异常通常要结合订单记录、生产或库存数据，以及相应的业务制度来判断。分析人员需要反复在数据库、报表和文档之间切换，还要向同事解释结论是怎么得出的。SupplyMind 把查数、检索制度和整理证据放到同一个分析会话里，让读报告的人能够回到原始依据。

## 可以用它做什么

- **看运营指标**。浏览采购履约、库存和质量数据，或用自然语言追问具体业务问题。
- **推演交付延期**。选择供应商、计划交付日期和延期天数，对比基线与推演后的准时率。
- **联合查数与查制度**。例如问“哪些采购订单超期，制度要求怎么处理？”系统可以检索业务数据库和已导入的制度文档，在回答中附上数据和文档引用。
- **导出和复核**。将分析导出为 PDF，按组织角色管理数据源和报告，并查看分析进度和审计记录。可接入 PostgreSQL 和 MySQL。

## 核心实现

- **多智能体协同**。LangGraph 按问题类型调度数据分析和知识检索 Agent。混合问题通过 `Send` 并行查数和检索文档，再汇总结果并校验引用。
- **多轮对话与记忆**。载入近期问答并按上下文预算裁剪历史，用 Deep Agents 补全追问中省略的业务主体和筛选条件。常用指标、产品线等偏好按租户和用户隔离，供后续会话召回。
- **MCP 工具与权限控制**。将表结构查询、SQL 执行和文档检索封装为 MCP 工具。使用 SQLGlot 检查只读 SQL、表白名单和危险函数。需要审批的操作通过 LangGraph Interrupt 暂停，收到审批后恢复。
- **异步任务与恢复**。Celery 和 Redis 调度分析任务，结合 LangGraph Checkpoint、事务型 Outbox 和幂等校验处理任务投递与重试。前端可按事件编号续接 SSE 分析进度。
- **链路追踪与回归评测**。通过 OpenTelemetry 追踪分析链路，在运行记录中查看模型 Token 用量。SQL 生成与文档重排策略可进行版本对照，并按查询结果、引用和安全用例评估。

后端使用 Python 和 FastAPI，前端使用 React、TypeScript 和 Vite。PostgreSQL 与 pgvector 保存平台数据和向量，MinIO 保存文件和报告。演示业务数据放在独立的源库中。

## 新建空白演示环境

安装并启动 Docker Desktop（Linux 容器）或 Docker Engine 和 Compose v2 及以上版本。首次构建需要联网下载镜像和依赖。进入 SupplyMind 目录。首次启动时执行以下命令。已有本地配置时，跳过复制步骤。

```bash
cp -n .env.example .env
docker compose up -d --build
docker compose ps -a
```

如需在本机避开前端端口冲突，可在环境文件中设置 `SUPPLYMIND_WEB_PORT`。下表使用默认端口。

首次启动会初始化数据卷、迁移数据库，并生成制造业演示数据。`migrate` 和 `minio-init` 以状态码 0 退出表示对应初始化已完成。再次启动时使用已有的 `.env` 和数据卷。

| 入口 | 地址 |
| --- | --- |
| 工作台 | http://localhost:5173 |
| API 文档 | http://localhost:8000/docs |
| 服务就绪状态 | http://localhost:8000/api/v1/health/ready |

在工作台登录时填写组织 `demo-factory`、邮箱 `admin@demo.local`、演示密码 `ChangeMe123!`。打开「数据源」可查看已登记的数据库，选择演示 PostgreSQL 数据源进行连接测试。本机版服务端口绑定到回环地址，演示账号和模板凭据仅供本机使用。

## 模型与知识库

登录、查看已登记的数据源及浏览控制台可以先独立使用。自然语言分析需要可访问的对话模型，文档向量检索需要 Embedding 服务。在控制台「模型配置」中设置服务，或在 `.env` 中填写 `SUPPLYMIND_CHAT_BASE_URL`、`SUPPLYMIND_CHAT_MODEL`、`SUPPLYMIND_CHAT_API_KEY` 及对应的 `SUPPLYMIND_EMBEDDING_*` 参数。模型服务的 API 密钥由使用者自行提供。向量维度应与模型输出一致。修改 `.env` 后运行 `docker compose up -d` 使配置生效。

可将随包的九份供应链业务资料导入演示组织：

```bash
docker compose exec -T api python -m scripts.seed_demo_content
```

已配置可用的 Embedding 服务时，脚本会尝试生成索引。未配置时，文档进入待处理队列；配置完成后可在知识库中重试摄取。零售等公开数据集使用独立导入程序，数据文件按需从 UCI 下载。例如：

```bash
docker compose exec -T api python -m scripts.import_uci_online_retail
```

PDF 导出由后台任务处理。图片识别需可达的视觉模型服务；语音转写首次使用时需要下载对应的 Whisper 模型。按需启用 `observability` 或 `enterprise-ai` Compose 配置组，相关连接参数见 `.env.example`。

## 停止与再次启动

```bash
docker compose stop
docker compose up -d
```

停止服务会保留数据卷。启动异常时可用 `docker compose logs --tail=100 migrate api worker` 查看对应服务日志。
