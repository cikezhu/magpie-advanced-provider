# 配置页编辑器（Vue 3 + vue-echarts）

`src/page/editor` 是配置页的 Vue 前端源码。`npm run build:page` 生成 `page/editor/` 预构建产物（随发布包分发）；源码安装没有预构建时，页面服务（`src/lib/page-build.ts`）在运行时打包：Bun 宿主用 `Bun.build`，Node 回退到 `esbuild`。

| 文件 | 说明 |
| --- | --- |
| `main.ts` | 入口：注册 ECharts 组件、挂载 `#app` |
| `app.ts` | 外壳：顶栏、侧边栏、主视图切换与初始化 |
| `runtime.ts` | 状态（`state` / `chrome`）、API 请求与令牌、校验、保存/还原/重启、侧边栏操作 |
| `fields.ts` | 基础字段控件：`FieldFrame`、`SecretInput`、`ListEditor`、`KvList`、`CronEditor` 与 `BasicField` |
| `form.ts` | 全局/模板/供应商表单（分区卡片、继承与错误展示） |
| `accounts.ts` | API key / 账号池、`cred` 与 `balance_key` 绑定、立即签到 |
| `models.ts` | 模型字段：自动获取 / ID 列表 / 手动声明与 catalog 补全 |
| `telegram.ts` | Telegram Accounts：应用凭据、账号行与扫码登录 |
| `routes.ts` | 路由管理：接管开关、优先级拖动与声明覆盖 |
| `checkin.ts` | 供应商签到字段：预设 / 自定义 / 上传代码 |
| `overview.ts` | 概览：账号统计（vue-echarts 折线图）、余额与签到 |
| `failures.ts` | 失败记录：筛选与请求/响应详情 |
| `json.ts` | JSON 源码编辑器与签到代码编辑器 |
| `icons.ts` | 内联 SVG 图标 |
| `sections.ts` | 全局/模板/供应商表单的分区与字段定义 |
| `vnode.ts` | `h` 变长子节点包装（Vue 类型只声明 3 个参数） |

纯逻辑（合并、路径读写、校验、模型元数据）在 `src/page/logic.ts`，页面服务在请求 `/logic.js` 时去类型并以 classic 脚本先行提供给浏览器，暴露为全局 `AutocompactLogic`（`checkin-cron.js`、`service-bridge.js` 同理）。`vue`、`vue-echarts`、`echarts` 与 `esbuild` 在 `devDependencies` 中；发布包通过 `build:page` 内置预构建产物，运行时优先使用，安装后不需要这些依赖。
