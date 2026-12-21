# 配置页编辑器（Vue 3 + vue-echarts）

`src/page/editor` 是配置页的 Vue 前端源码。仓库不提交构建产物；`pnpm run build:page` 在 `page/editor/` 生成预构建产物与源哈希清单 `manifest.json`（发布工作流生成并内置到发布包）。页面服务（`src/lib/page-build.ts`）在预构建存在且源哈希一致时直接使用；否则在运行时打包：Bun 宿主用 `Bun.build`，Node 回退到 `esbuild`；运行时构建失败则回退已有预构建。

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

打包产物是经典脚本 IIFE（`format: "iife"`），`page/index.html` 用 `<script src="editor/app.js" defer>` 加载，不能用 `type="module"`：Magpie 在沙箱 iframe（不透明源 `Origin: null`）中打开配置页，静态资源按设计不返回 CORS 头，模块脚本会被 CORS 拦截导致空白页。

纯逻辑（合并、路径读写、校验、模型元数据）在 `src/page/logic.ts`，页面服务在请求 `/logic.js` 时以 classic 脚本提供给浏览器，暴露为全局 `AutocompactLogic`（`checkin-cron.js`、`service-bridge.js` 同理；源哈希一致时直接使用预构建的 `logic.js` 等文件）。`vue`、`vue-echarts`、`echarts` 与 `esbuild` 在 `dependencies` 中，供仓库/源码安装运行时构建使用；发布打包前 `pnpm run strip:page-build-deps` 会从 `package.json` 中剥离这些声明，发布包使用内置预构建产物。
