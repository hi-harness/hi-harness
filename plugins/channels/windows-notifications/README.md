# Windows 通知渠道

Windows 安装版注册本机设备，通过 `windows-local` 连接把用户勾选的应用通知预览交给当前 PA。连接默认关闭。宿主负责 WinRT 权限、应用订阅和加密待投递记录，插件负责检查设备及整批输入，通过渠道宿主将带有 Windows 来源的事件持久化。

同一设备的同一条预览使用稳定请求 ID，重复提交返回原事件回执。仅支持接收。宿主行为及真机验收入口见[桌面安装版](../../../apps/desktop/README.md#windows-11-x64-安装版)，管道与真实 Gateway 回归见[账号集成测试](../../../tests/desktop-accounts.test.mjs)。
