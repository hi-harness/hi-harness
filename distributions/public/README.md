# @hh/distribution-public

发行注册小嗨、蓝猫、hi harness 经典与狐狸 Homie，`plugin-packages.json.desktop.defaultPetId` 指定小嗨为默认外观。用户在「设置 → Pet」点击「使用此 Pet」后，保留其手动选择，重启不恢复默认。新增 Pet 只需加入资源包依赖与清单；不向 desktop/runtime-service 添加具体实现依赖。步骤见 [Pet 插件指南](../../docs/development/pet-plugins.md)。

对外发行装配：选择插件包、构建安装清单，启动通用 Runtime Service 和桌面宿主。这里拥有具体插件依赖；端和服务只依赖 SDK 及安装清单。

`plugin-packages.json` 是受信部署输入；清单中的模块路径基于发行包，随 pnpm deploy 一起移动。`src/runtime.ts` / `src/desktop.ts` 选择本发行清单；`hh.json.pluginCatalog` 可显式替换服务清单。账号登录与账号模型通过 RuntimeServiceDependencies 注入，不依赖来源连接。

验收包括工作区边界、未选插件不加载、独立登录和实际部署闭包检查。

构建输入 distributions/public/config/desktop-ingestion.json 选择初次安装的来源；macos 的空对象表示由插件生成本机标识，飞书的空对象表示随包安装官方 CLI，用户首次连接时创建应用并授权。Gmail 只有显式应用注册参数才会进入安装默认项。删除安装默认项不会删除已存配置。

独立构建、测试及安装包操作见 [公版构建](BUILD.md)。公版使用本目录 config 内的桌面默认配置和发布版本。macOS 的 Application Support 和 Windows 的 LocalAppData 均以 `hiharness` 为公版数据根目录，员工版保留 `HH`。Windows 公版的通知和 Pet 导入使用 `hiharness-public://` 唤起本版。

通用 JEV 协议和默认小嗨形象随公版发布。登录表单根据已安装提供方声明的独占策略展示邮箱切换入口；默认使用邮箱。

公版源码提供 @hh/memory-access 的后端接口与工具适配，供发行按需接入。默认插件清单保持独立。
