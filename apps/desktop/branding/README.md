# Desktop 品牌素材

应用图标使用用户提供的 1024 × 1024 hi harness 原图，保存在 `hi-harness-logo-source.png`。完整构图按比例放入居中的 896 像素圆角方形，保留蓝色下半区和 harness 字样，外侧透明。输出为 `../public/hh-app-icon.png`。原生构建统一生成 `HH.icns`，用于安装包、Finder、Dock 和 macOS 系统通知；正式包、开发壳和独立采集壳均声明 `CFBundleIconFile`。

在仓库根目录重建图标：

```sh
swift apps/desktop/branding/render-app-icon.swift apps/desktop/branding/hi-harness-logo-source.png apps/desktop/public/hh-app-icon.png
```

菜单栏从同一应用图标缩放生成 `HHStatusIcon.png`，以彩色图片显示，在浅色和深色菜单栏下均保留蓝色。未读计数沿用现有逻辑。

Windows 原生宿主将同一图标的多分辨率 `Assets/HH.ico` 用于可执行文件、主窗口和系统托盘。MSIX 从应用 PNG 生成开始菜单和任务栏资源，并在 PRI 中登记不同显示缩放比例下默认、浅色和深色模式的图标，让浅色和深色模式使用无系统底板的图标。

经典 Pet 的 GIF、静态帧与动画图集见 `../public/hh-companion-wave.gif`、`../public/hh-companion-still.png` 和[经典 Pet](../../../plugins/pets/classic/README.md)，原始分层图和生成器继续供动画使用。`fox-homie-source.png` 根据用户参考图生成，提示词见 [homie-prompts.json](homie-prompts.json)；狐狸资源的装配、动作与验收见 [狐狸 Pet](../../../plugins/pets/fox-homie/README.md)。

蓝猫睡姿源图为 `blue-cat-sleep.png`，提示词见 [blue-cat-sleep.prompt.txt](blue-cat-sleep.prompt.txt)。`pack-blue-cat-sleep.swift` 将呼吸和小 z 打入蓝猫图集最后一行，由 Pet 的 `sleeping` 动作播放，不在宿主固定角色素材。

DMG 安装引导采用浅蓝渐变，提示将 `hi harness` 拖入 Applications，并同时展示中文和英文。`render-dmg-background.swift` 生成 2 倍分辨率背景；真实图标、名称和位置由 Finder 提供，普通打包与公证重建共用 `scripts/build/macos-dmg.mjs`。
