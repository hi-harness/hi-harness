# 狐狸 Homie Pet

声明式 Pet 包，只发布 `pet.json` 和透明 PNG 图集，通过公开 `./manifest` 注册到发行装配；不运行插件代码。注册与协议见 [Pet 插件指南](../../../docs/development/pet-plugins.md)。

形象依据 Fox Homie 参考图制作：蓝紫色身体、奶油色脸颊与尾尖、卷曲大尾巴和挥爪。包含空闲眨眼、工作点头、等待歪头、异常垂耳、新结果回应、招手及左右拖动八种动作，每段八帧。当前不声明方向注视帧，鼠标移入保持空闲动画，点击仍会招手；减少动态效果时显示静止帧。

素材通过内置 imagegen 生成，提示词见 [homie-prompts.json](../../../apps/desktop/branding/homie-prompts.json)。原始逐帧画稿保存在 desktop/branding；打包脚本只整理格距、留白和基线，不重画角色。只发布已检查的八行动作，未采用原稿末两行的方向草图。

```sh
swift apps/desktop/branding/pack-fox-homie.swift apps/desktop/branding/fox-homie-source.png plugins/pets/fox-homie/assets/spritesheet.png
```

验收：发行目录包含狐狸；八种动作有实际逐帧变化且耳朵、尾巴不越格；管理页可预览、应用，主聊与原生浮窗同步切换；重启恢复选择，减少动态效果时静止。图集为 1536×1536、8 列 8 行、每格 192×192。
