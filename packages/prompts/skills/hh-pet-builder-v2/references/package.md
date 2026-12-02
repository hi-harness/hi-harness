# 包格式与工具

将整个 `hh-pet-builder-v2` 目录复制到技能目录，通过 `$hh-pet-builder-v2` 或「用 hh-pet-builder-v2 创建 hi harness 宠物」调用。以下命令在技能目录执行。Python 3 标准库即可校验和打包三种格式。需要生成 GIF 的逐帧 HTML 预览或组装 PNG 时使用装有 Pillow 的 Python。运行期间不需要网络或 hi harness 服务。

```sh
python3 scripts/pet_pack.py styles
python3 scripts/pet_pack.py validate /work/pet
python3 scripts/pet_pack.py preview /work/pet /work/preview.html
python3 scripts/pet_pack.py pack /work/pet /work/pet.zip
```

ZIP 根目录放 `pet.json` 和所有声明的 `assets/<名称>.<png|svg|gif>`。文件名使用英文字母、数字、下划线和短横线。脚本仅打包声明的素材，交付时用户可以从「设置 → Pet」导入。更新已有角色沿用 ID 并增加版本号，保留原包。

## 从旧包制作 V2

以现有可用清单为起点。保留顶层 `id`、`kind: "pet"`、`contractVersion: 1`、`implementation`、`name`、`description` 与主图信息。将 `pet.schemaVersion` 改为 2，增加 `pet.sheets` 数组，保留完整 `clips` 和可选的 16 个注视帧。主图继续承载封面和注视。新资源各自从 0 编号。

以 320×320 单帧角色为例，额外素材可以这样声明：

```json
[
  { "atlas": "assets/butterfly.gif", "columns": 4, "rows": 1 },
  { "atlas": "assets/stars.svg", "columns": 4, "rows": 1 }
]
```

GIF 自身画布为 320×320，共 4 个内部帧；SVG 的实际宽高为 1280×320，按 4 格切分。所有素材与主图共用单帧尺寸。初次创建可参考旧包的 8 个必填动作及各自的 `frames`、`durationsMs`，详见 [动作](actions.md)。例如将 `clips.idle` 配置为：

```json
{
  "frames": [0, 1],
  "durationsMs": [600, 350],
  "selection": "random",
  "variants": [
    {
      "atlas": "assets/butterfly.gif",
      "frames": [0, 1, 2, 3],
      "durationsMs": [450, 260, 400, 340]
    },
    {
      "atlas": "assets/stars.svg",
      "frames": [0, 1, 2, 3, 2, 1],
      "durationsMs": [420, 260, 420, 460, 280, 300]
    }
  ]
}
```

动作本身是候选 0，后续候选从 1 开始。每段省略 `atlas` 即引用主图。固定选择填候选索引，默认 0。随机选择使用 `"random"`；同动作 300 秒内复用选择，期满后再次触发才重抽。悬停和招手结束后继续底层动作原先的候选。在离线预览选择「候选」逐一测试，按「按配置」恢复真实选择规则。

更新已有包时保留原有的 `localization.defaultLocale` 和 `localization.translations`。存在 `localization` 时，宿主优先按该配置显示。顶层名字与简介作为缺省文案；可选 `translations` 使用语言标签为键，每种语言必须有名字，简介可选。例如：

```json
{
  "zh-CN": { "name": "咪哆", "description": "爱追蝴蝶、数星星的短腿橘白猫。" },
  "en": {
    "name": "Miduo",
    "description": "A little tabby who chases butterflies and counts stars."
  }
}
```

## 制作与验收

PNG 主图可由编号 `000.png`、`001.png` 等组装。先将其他声明的资源放入包内，然后运行 `python3 scripts/pet_pack.py assemble /work/pet /work/frames`。序号按网格先行后列，组图不裁切、缩放；`prepare_frames.py` 支持拆分与统一裁切。试片可以给 assemble 或 preview 加 `--partial`，交付 ZIP 要有八个基础动作。

打开生成的 HTML，切换语言、动作、候选和注视，暂停、逐帧或切换背景观察小尺寸清晰度与循环。GIF 由 Pillow 按其透明度和恢复规则解码为逐帧预览，再按清单的时长播放。最后用真实目标版本 hi harness 导入和应用，核对 Web 与原生桌宠；独立预览不能代替宿主验收。
