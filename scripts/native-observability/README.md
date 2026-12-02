# Codex native context observer

独立的本地只读工具，不接入 hi harness 产品运行链路，不修改原生 session。Python 3.9+，无第三方安装依赖。

```sh
python3 scripts/native-observability/observer.py serve \
  --allow-root /absolute/path/to/context-audit \
  --port 8891
```

打开 http://127.0.0.1:8891 ，默认发现运行中的 hi harness，选择服务、账号/Agent与会话后读取原生历史。高级入口可指定JSONL、thread/read JSON、native-store JSON或回归产物目录。`--codex-home` 默认为 `~/.codex`；`--hh-db /absolute/hh.sqlite` 可补充 conversation/run/nativeThread 关联。页面不会自动扫描历史正文。一个目录仅加载已约定的 native-wire、compiled、cases、history-_ 和 native-store-_ 文件。

默认界面集中选择同一实例的 Main / Goal session，Goal 展示名称与短 ID。左侧平铺用户消息、助手消息、工具调用、工具返回与模型响应记录；点一次就在右侧显示完整正文，JSON 自动缩进。详情有“完整内容”“LLM Call / 上下文”“原始记录”三个页签，筛选与分页独立保留；实际协议/编译候选分独立来源页签。高级入口保留 upstream 完整 HTML renderer、CSS、JS、侧栏及分析 UI。快照按稳定标识去重，不将编译候选当作原生消息；文本差异与上游统计不能用于推断完整请求或费用结算。

## 开源来源

复用 [QuarterNomad/codex-session-viewer](https://github.com/QuarterNomad/codex-session-viewer)，固定 commit `95357e90fefd041dfd5829f1dd802db516a337d0`，MIT，版权 Colin Mason 2026。`vendor/codex_transcript_viewer` 保留整个源包，原许可证见 `vendor/LICENSE`。未修改 vendor 源码；hi harness/SQLite 适配在外层完成。上游依赖 JSONL，无法直接读取 0.167 paginated SQLite、hi harness compiled/RPC，所以补充这些入口。

同时调研了 MIT 的 [Ax-For/session-observer](https://github.com/Ax-For/session-observer) 和 [anri-asaturov/codex-session-viewer](https://github.com/anri-asaturov/codex-session-viewer)。前者默认扫描多目录且部署较重；后者前端构建依赖更多。本工具优先沿用能直接本地运行的 Python viewer。

## 数据边界

- `hh-compiled-candidate`：hi harness 冻结编译输入，不保证每一部分都被本轮发送。
- `hh-wire-input`：记录到的 app-server 请求，如 baseInstructions、turn/start、turn/steer；不是 LLM HTTP 请求。
- `native-record`：Codex 持久记录或 thread/read 展示记录。原生历史可能被压缩或只持久化部分信息。
- 字符数、文本公共前缀、输入 diff 不代表 token、缓存命中或模型完整上下文。cacheHitRate 保持未知。
- 不展示私有 reasoning；不打开 auth/token 文件。对常见凭据字段及文本尽力脱敏，但这不是任意文本的敏感信息检测器；产物仍应视为私有。
- 仅监听 127.0.0.1，无上传功能；拒绝非本机 Host 和许可目录外路径。没有写入原生数据库的端点。
- SQLite 使用 mode=ro / query_only；只读取指定 thread，分页默认 1000 条，可下一页。schema 不支持时明确报错。若只有 state 没有 history 数据，则尝试原生 rollout 文件。
- 每文件或当前页最大 64 MiB，JSONL 单行最大 8 MiB。超限明确失败，不伪装成完整数据。
- 原生 SQLite 是展示历史，不提供完整模型请求，也不保证 system/baseInstructions 能在所有版本恢复；有 header 时展示 header，否则用实际 RPC 捕获交叉核对。

## 导出与验证

```sh
python3 scripts/native-observability/observer.py export \
  --thread THREAD_ID --out /absolute/new-export.json
python3 -m unittest discover -s scripts/native-observability -p 'test_*.py' -v
```

导出拒绝覆盖已有文件。独立集成脚本可导入 `native_store.read_native_thread(codex_home, thread_id, offset=0, limit=1000)`，返回可 JSON 序列化对象。临时 home 清理前导出；不要复制完整数据库或 auth 文件。

已验证：合成 SQLite 分页、指定 thread 隔离、私有推理/凭据字段过滤、数据库字节不变、路径边界、RPC steer 差异、开源 HTML 渲染；真实 hi harness E2E compiled/native-wire/thread-read 产物及 0.167 paginated SQLite 导出（2 个 thread、13 条原生 item）可解析，base_instructions 头部已恢复展示。界面验证使用 ego-browser；HTTP 成功与页面交互验收分别记录。

## 本机 hi harness 与分层展示

默认自动发现监听中的安装版/开发版 hi harness，读取进程 cwd/hh.json 的 storage.dataRoot（包括 .data），优先该真实数据目录。选择实例后通过已确认目录的 pa.sqlite 只读投影本地账号/Agent/会话元数据；这不是当前 App 登录身份认证，不读 Keychain，不以默认账号 API 的空结果代表全部账号。数据库锁定时明确显示数量未知，不用 immutable/nolock，不暂停 hi harness。

选择业务会话后，仅按其 nativeSessionId 精确读取 Codex；支持选择该会话保存的历史 native session。默认 ~/.codex，同时检查该实例 runtime-profiles.json 的 codexHome；未知位置明确失败，不加载相近 thread。工具不会改 hi harness 数据或创建会话。

回归包按 Session 分泳道，共享真实时间轴（密集动作按时间桶聚合；缺时间不推测）。下方独立显示原生历史、实际协议、hi harness 编译候选。历史按 thread/turn/item ID 合并重复快照，合法同文本不同item保留；JSONL的UI镜像在有同轮authoritative message时不重复计数。工具调用和返回分别展示，模型响应保留 response_id / 用量；不能据此还原每次 LLM Call。原版MIT viewer保留在高级入口。

本机 hi harness 业务库可能独占锁定，账号归属保持未核验；已通过工作目录候选与原生线程精确 ID 读取当前实例的 Main / Goal 记录。合成存储测试覆盖多账号隔离、精确映射、无正文/凭据暴露和锁提示。浏览器外观与交互由主Agent验收。

`python3 scripts/native-observability/export_view.py /absolute/audit-dir /absolute/viewer.html` 生成不联网的单文件泳道查看器，保留完整条目。文件可能超过Orca内嵌限制，应直接浏览器打开。

Codex 0.167的已记录模型响应：按所选thread的rollout_path读取token_usage_record，要求thread_id与session_meta对应session_id都匹配，并限当前页涉及turn。response_id去重，usage为该响应增量，turn/thread累计仅供对照，不再次求和。记录时间不当请求延迟，不把缺少response_id关联的消息/工具猜绑到响应，不声称覆盖失败请求或完整LLM输入。回归artifact本身没有此类型，不能给旧回归伪造响应记录；合成fixture覆盖解析与隔离。

数据库不可读时的工作目录候选关联：只查已确认 hi harness 进程的hh.json/workspaceRoot、dataRoot/goals和profile.cwd边界下的Codex state元数据，Main仅{scopeHash}/main、Goal仅goals/{id}，旧共享profile.cwd标记未知类型。不查询普通项目根目录、不推测业务账号。显示“按工作目录候选关联，业务账号未核验”，属于较弱证据，不能等价 hi harness 数据库映射。实测开发版2个Main目录共10原生线程；从用户所选目录精确native ID读取成功，8条记录中有3条真实response usage（不包含完整模型请求）。运行实例随用户启动/退出动态变化。

实时与独立原生会话均支持分页：默认1000条原生item，详情中显示范围/总数与“下一页”；实例翻页固定当前native ID，响应用量按本页涉及轮次附带。已真实HTTP验证limit=1两页item ID不同，防止实际服务入口永久停在第一页。最后16项基础与分页边界共17项测试通过。

当前后台运行由独立进程组承载，stdin为DEVNULL，无LaunchAgent。PID保存在 `.runtime/native-observability-server.pid`，日志 `.runtime/native-observability-server.log`；停止前核对该PID仍对应本工具，再执行kill。没有重启或修改 hi harness。

实例选择默认优先有 Codex 原生记录的账号与 Agent，用户明确选择的账号保持不变。未检出会话时不宣称 hi harness 没有聊天记录；展示关联来源和读取告警。页面可见且尚未检出原生记录时，每 4 秒串行刷新所选实例元数据，发现记录后停止；隐藏页面不查询。切换实例/账号/Agent 后丢弃旧请求响应，避免迟到的空列表覆盖新选择。

打开会话后地址栏保存实例、账号范围、Agent、业务会话与原生线程的链接。打开链接仍先发现当前服务，再逐层核验关联，无法跳过关联校验读取任意线程。实例退出或 PID 变化后需重新选择。前端选择与空态回归：`node --test scripts/native-observability/selection.unit.test.mjs`。

显式指定 `--hh-db` 时，同时从该数据库所在目录及上一层目录查找 desktop-connection.json；仍要求连接文件的端口与唯一监听进程匹配。用于 hi harness 通过独立配置目录启动、进程 cwd 不在配置目录的情况，不重启 hi harness。

## 事件详情与请求边界

“LLM Call / 上下文”直接列出可核实的线程指令、工具定义和当前事件之前的已记录历史，无需逐层展开。选择模型响应时，因为没有消息与 response_id 的精确关联，只展示当前页线程历史，不能把同轮所有工具猜绑到某个响应。页面明确标注“完整 LLM 请求未采集”；RPC 是 hi harness → Codex，并非 Codex → 模型。当前采集不包含出站请求体，历史请求无法事后完整恢复。

实时查看会合并启动时已许可目录中的 native-wire.jsonl，仅取当前原生线程和本页轮次；不同来源仍分开显示。Codex SQLite 无法只读打开时，检查对应 home 下最多 500 个 rollout 文件的首条 session_meta，只按实例工作目录和精确线程 ID 关联；选定后才读取该线程正文，明确提示降级与缺失，保持 64 MiB / 8 MiB 边界、分页及脱敏。刷新发现结果整体发布，避免多个页面刷新时短暂清空已有实例关联。
