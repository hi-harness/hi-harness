# 项目代理索引

## 开发约束

- 本仓为公版 `dataclaw/hi-harness`。当前 UI 迁移分支为 `UI-调整相关`，从 2026-12-02 拉取的 `origin/main`（`382805c`）整合；旧 UI 快照仅作为视觉增量来源，保留公版最新业务、接口与本地化逻辑。
- 通用 UI、主题、图标与开发工作台均在本仓维护。公司专属登录、OKR 与员工插件不纳入公版迁移。
- 本机公版开发预览使用本仓 `pnpm dev --chat-only`。工作台关键页面读取可用的本机服务和当前账号数据，连接配置与凭据保存在 Git 忽略目录。
- 默认不运行独立 lint、format、typecheck、test 或 build。用户要求查看界面时，仅启动开发预览所需编译，并明确验证边界。
- 通用 UI 的现有交互、事件、键盘行为、滚动策略和业务接口保持不变。
- HeroUI 基础主题遵循最新产品覆盖：导航灰、主体白、表单无投影描边、分割线 0.5px。大内容弹窗居中，使用自身投影、半透明蒙层和轻微背景模糊。详细边界见 UI 基础文档。
- 公版主导航中的进展与事项使用独立 `#updates`、`#todo` 路由；工作台复用相同真实页面，不恢复旧版双栏事项结构。

## 前端文档

- [UI 基础样式与工作台](frontend/ui-foundations.md)：HeroUI 官方主题与图标来源、真实组件复用、基础变量与源码保存入口；继续调整基础 UI 前读取。

## 已完成任务

- [日期控件外观刷新](workflow/done/261202-date-controls-refresh.md)：所有日期／时间入口、共享 Flatpickr 外观、表单兼容与工作台同步。
- [工作台关键页面](workflow/done/261202-workbench-key-pages.md)：真实页面 iframe、全局主题同步、视口与本机浏览器传输边界。

- [HeroUI 默认主题与图标对齐](workflow/done/261202-heroui-default-alignment.md)：官方 3.2.8 主题、控件适配、工作台及 Gravity 图标的实施边界。

- [基础 UI 刷新与工作台](workflow/done/261202-ui-refresh-workbench.md)：首轮刷新范围、历史双仓预览和交付边界；当前公版入口以 UI 基础文档为准。
