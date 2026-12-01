# 包格式与工具

Python 3 标准库可校验和打包；组图另需 Pillow。运行前检查依赖，不依赖 hi harness 仓库或网络服务。

```text
pet.zip
├── pet.json
└── assets/
    └── spritesheet.png
```

清单示例结构（帧索引和时长由实际动作决定）：

```json
{
  "id": "pet-companion",
  "kind": "pet",
  "version": "1.0.0",
  "contractVersion": 1,
  "implementation": "implemented",
  "name": "我的伙伴",
  "pet": {
    "schemaVersion": 1,
    "renderer": "sprite-sheet",
    "atlas": "assets/spritesheet.png",
    "columns": 8,
    "rows": 1,
    "frameWidth": 128,
    "frameHeight": 128,
    "posterFrame": 0,
    "clips": {
      "idle": { "frames": [0], "durationsMs": [1000] },
      "working": { "frames": [1], "durationsMs": [1000] },
      "waiting": { "frames": [2], "durationsMs": [1000] },
      "failed": { "frames": [3], "durationsMs": [1000] },
      "review": { "frames": [4], "durationsMs": [1000] },
      "greet": { "frames": [5], "durationsMs": [1000] },
      "dragLeft": { "frames": [6], "durationsMs": [1000] },
      "dragRight": { "frames": [7], "durationsMs": [1000] }
    }
  }
}
```

上例仅说明结构，为八种静态姿态，不代表完成动态制作。正式版本按生成结果填写 clips。

```sh
python3 scripts/pet_pack.py styles
python3 scripts/pet_pack.py assemble /work/pet /work/frames
python3 scripts/pet_pack.py validate /work/pet
python3 scripts/pet_pack.py preview /work/pet /work/preview.html
python3 scripts/pet_pack.py pack /work/pet /work/pet.zip
```

组图输入为按索引命名的 `000.png`、`001.png` 等，数量等于格数，各帧尺寸与清单一致。脚本不裁切或缩放角色。先写清单，再组图。

预览 HTML 为离线文件，可切换动作、缩放和背景。打包只包含清单和图集，创作记录、原图及预览留在工作目录。更新同一角色沿用 ID 并更新版本；新角色使用新 ID。导入遇到同 ID 时由用户确认替换。

## 试片与帧准备

试片可只含已制作的动作：`assemble` 和 `preview` 加 `--partial`。`validate` 和 `pack` 始终要求八个基础动作，另接受可选的 `sleeping` 睡眠动作。缺少基础动作的试片不能作为最终包。

规则网格拆帧、整套统一裁切缩放及占比报告需要 Pillow：

```sh
python3 scripts/prepare_frames.py split /work/grid.png /work/raw --columns 4 --rows 2
python3 scripts/prepare_frames.py normalize /work/all-raw-frames /work/frames --size 320 --occupancy 0.9
python3 scripts/prepare_frames.py report /work/frames /work/occupancy.json
```

拆帧只适用于无间隔、无标签的规则网格。统一处理的输入必须包含全部动作和注视帧，不能分别归一化每个动作。工具用整套可见边界的并集进行一次共同裁切和等比缩放，不改变各帧相对比例；原图角色尺度不一致时先修正生成结果。报告中的边界包括道具与伸展肢体，只用于发现留白、裁切和不透明背景，不能替代头身尺度的视觉验收。

离线预览支持十六方向、暂停、逐帧及25%–500%缩放。连续切换动作时观察头部、躯干尺寸，检查小头像占比与最大尺寸边缘。
