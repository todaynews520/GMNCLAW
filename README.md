# GmnClaw

飞书 + Codex 的 MCP 服务，当前采用 **飞书服务端 SDK 长连接模式（WSClient）** 接收事件回调。

## 运行前准备

1. 本机安装并启动 PostgreSQL（建议 15+）
2. 配置 `.env`（可参考 `.env.example`）
   - `FEISHU_MODE=long_connection`（默认）
   - `APP_PORT` 控制应用 HTTP 端口
3. 在飞书开放平台完成以下配置：
   - 应用类型：企业自建应用
   - 事件订阅方式：**使用长连接接收事件**
   - 订阅事件：`im.message.receive_v1`
   - 应用已发布（未发布时长连接不可用）

## 安装与初始化

```bash
npm install
npm run db:migrate
npm run dev:config-check
```

## 开发/测试直接运行（方式一）

```bash
npm run dev:server
```

默认服务：
- 应用服务：`http://0.0.0.0:3000`
- MCP 服务：`http://127.0.0.1:${MCP_PORT}`（由 `.env` 控制）

> 飞书入站消息不再依赖 `/feishu/events` Webhook，而是由长连接通道直接推送到进程内处理。

## 接入模式切换

- `FEISHU_MODE=long_connection`：默认推荐，使用 SDK 长连接接收事件
- `FEISHU_MODE=webhook`：兼容模式，启用 `/feishu/events` 路由

## 常用命令

```bash
# 类型检查
npm run typecheck

# 构建
npm run build

# 飞书链路冒烟
npm run smoke:feishu

# 飞书长连接冒烟
npm run smoke:feishu:ws

# SDK 集成测试
npm run test:sdk
```

## 故障排查（长连接）

如果飞书侧提示“应用未建立长连接”：

1. 确认应用已发布
2. 确认订阅方式已切到“长连接”
3. 确认进程正在运行且可访问公网
4. 检查日志中是否出现 `feishu_long_connection_started`
