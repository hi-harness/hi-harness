# hi harness 经典 Pet

声明式 Pet 包，只提供 `pet.json` 和 PNG 素材，不运行代码。

通过公开 `./manifest` 注册到发行装配，协议与新增步骤见 [Pet 插件指南](../../../docs/development/pet-plugins.md)。

验收：构建目录校验通过；八种动作有实际逐帧变化，16 向注视可辨；管理页、主聊、浮窗和面板同步切换；开启减少动态效果后保持静止。

复用现有 hi harness 分层形象，包含眨眼呼吸、工作摇摆、等待歪头、异常摇头、新结果轻跳、招手、左右拖动与 16 向注视。插件只发布生成的图集与声明，客户端不执行生成器。

在仓库根目录重建素材：

```sh
swift apps/desktop/branding/render-classic-pet.swift apps/desktop/branding/hh-companion-layers.png plugins/pets/classic
pnpm exec prettier --write plugins/pets/classic/pet.json
```
