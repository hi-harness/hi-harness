# 蓝猫 Pet

声明式 Pet 包，只提供 `pet.json` 和 PNG 素材，不运行代码。

通过公开 `./manifest` 注册到发行装配，协议与新增步骤见 [Pet 插件指南](../../../docs/development/pet-plugins.md)。

验收：构建目录校验通过、管理页可预览、浮窗和面板可切换。

蓝猫素材从 desktop/public/blue-cat 迁入；保留原有动作帧序、时长和 16 个注视方向。

素材由 hatch-pet / imagegen 为 hi harness 生成，透明立体插画画风。图集 1536×2496、8 列 12 行、单格 192×208；前 11 行保留原动作，第 12 行是趴睡、呼吸与小 z。运行时采用本包 JSON 定义，不使用 Work Pets 的注册协议。

睡姿源图与生成提示词位于 `apps/desktop/branding/blue-cat-sleep.*`；在仓库根目录运行 `swift apps/desktop/branding/pack-blue-cat-sleep.swift apps/desktop/branding/blue-cat-sleep.png plugins/pets/blue-cat/assets/spritesheet.png` 可重新打入最后一行，保留前 11 行。
