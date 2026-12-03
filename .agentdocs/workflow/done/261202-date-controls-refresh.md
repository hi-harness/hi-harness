# 日期控件外观刷新

## 范围

用户要求日期控件也按当前 HeroUI 默认规范完整刷新。官方 3.2.8 已有 Calendar、DatePicker、DateRangePicker、TimeField；已有 Flatpickr 的行为层继续复用，不迁移 React Aria，不新增业务功能。

- 日期范围卡片：完整刷新现有 inline 月历和时分输入。
- 任务提醒／截止日期、用量起止日期、诊断日期：统一共享日期输入及可样式化的 Flatpickr 弹层。
- 原生任务时间：统一24小时输入外观，保留 HH:mm 值。
- 工作台：展示真实日期、时间、禁用与范围控件。

## 参数与约束

- DateInput 高36、radius12、field背景及阴影；日历图标16。
- DatePicker浮层padding12、radius20，单月宽276；Calendar宽252，日期36×36。
- today使用accent-soft，selected使用accent，hover使用default，禁用/邻月淡化，聚焦环沿用官方2px。
- 日期保持本地 YYYY-MM-DD，时分保持 HH:mm，外部受控值同步不触发业务回调；保留name、required、disabled、min/max、aria与表单校验。
- 表单草稿和业务保存逻辑不改；不要在非运行验收基础上宣称功能已验证。

## 实施状态

- [x] 官方参数与所有入口盘点。
- [x] 共享日期／时间输入。
- [x] 月历、范围、时分状态样式及旧覆盖清理。
- [x] 产品调用与工作台同步，新增五个日历参数。
- [x] 人工源码回看和长期规范更新。

回看修正：共享输入CSS排除内层和代理，避免双ring和重复透明度；诊断显式disabled；弹层限制在dialog与视口交集；Tab返回可见字段；空时间只开关不自动写入12:00。

默认不运行自动化检查或打开应用进行验证。
