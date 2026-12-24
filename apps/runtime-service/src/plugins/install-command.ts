import {
  PluginPermissionError,
  ApplicationError,
  pluginInstallOptions,
  pluginUninstallCommand,
  pluginUpdateCommand,
  type PluginUpdateResult,
  type RequestContext,
} from '@hi-harness/contracts';
import type { ConversationService } from '@hi-harness/conversations';
import type { PluginHost } from '@hi-harness/plugin-sdk';
import { PluginRuntimeCompatibilityError, pluginRuntimeApiVersion } from '@hi-harness/plugin-sdk';

function updateReceipt(results: PluginUpdateResult[], zh: boolean) {
  if (!results.length)
    return zh
      ? '当前助手没有已安装的 npm 插件。'
      : 'This assistant has no installed npm extensions.';
  return results
    .map(
      ({
        name,
        currentVersion,
        latestVersion,
        status,
        error,
        requiredPermissions,
        requiredRuntimeApi,
        runtimeApiVersion,
      }) => {
        const label = name + '@' + currentVersion;
        if (status === 'failed') {
          if (error === 'incompatible_runtime')
            return zh
              ? `${name}@${latestVersion} 需要 Runtime API ${requiredRuntimeApi}，当前是 ${runtimeApiVersion}。已保留原版本。`
              : `${name}@${latestVersion} requires Runtime API ${requiredRuntimeApi}; this Runtime provides ${runtimeApiVersion}. The installed version was kept.`;
          if (error === 'approval_required')
            return (
              (zh ? '新增权限，请核对后执行 ' : 'Review new permissions before running ') +
              'hh update ' +
              name +
              ' --allow=' +
              requiredPermissions!.join(',')
            );
          if (error === 'restore_failed')
            return zh
              ? label + ' 更新失败，旧版恢复也失败，请检查连接。'
              : 'Could not restore ' + label + ' after the update failed.';
          if (error === 'check_failed')
            return zh ? label + ' 检查更新失败。' : 'Could not check ' + label + ' for updates.';
          return zh
            ? label + ' 更新失败，已保留原版本。'
            : 'Could not update ' + label + '. The installed version was kept.';
        }
        if (status === 'current') return zh ? label + ' 无需更新。' : label + ' is up to date.';
        const versions = label + ' → ' + latestVersion;
        if (status === 'available')
          return (zh ? '有可用更新 ' : 'Update available for ') + versions;
        return (zh ? '已更新 ' : 'Updated ') + versions;
      },
    )
    .join('\n');
}

export async function runPluginCommandFromChat(
  context: RequestContext,
  input: { conversationId: string; clientMessageId: string; text: string },
  action: 'install' | 'update' | 'uninstall',
  conversations: ConversationService,
  plugins: PluginHost,
  language: 'en' | 'zh-CN',
) {
  const install = action === 'install' ? pluginInstallOptions(input.text) : undefined;
  const spec = install?.spec;
  const update = action === 'update' ? pluginUpdateCommand(input.text) : undefined;
  const uninstall = action === 'uninstall' ? pluginUninstallCommand(input.text) : undefined;
  if (
    (!spec && !update && !uninstall) ||
    (await conversations.main(context)).conversationId !== input.conversationId
  )
    throw new ApplicationError('invalid_request', 'Expected a plugin command in main chat');
  const commandReceipt = (messageId: string) => ({
    messageKey: action + '-' + messageId,
    sourceRef: 'plugin-' + action + ':' + messageId,
  });
  // Keep the chat bubble and idempotency key without queuing input for a later model turn.
  const receipt = await conversations.deliver(context, {
    ...input,
    wake: 'next',
    steer: false,
    transcriptOnly: true,
    legacyTranscriptReceipt: commandReceipt,
  });
  if (receipt.duplicate) return;
  const zh = language === 'zh-CN';
  let text;
  try {
    if (update) {
      text = updateReceipt(await plugins.update(context, update), zh);
    } else if (uninstall) {
      const { target, ...options } = uninstall;
      const removed = await plugins.uninstall(context, target, options);
      const label = removed.name + '@' + removed.version + ' (' + removed.pluginId + ')';
      const purged = removed.data === 'purged';
      text = zh
        ? '已卸载 ' + label + '。' + (purged ? '已删除插件的本地数据。' : '已保留插件的本地数据。')
        : 'Uninstalled ' +
          label +
          '. Plugin-owned local data was ' +
          (purged ? 'deleted.' : 'kept.');
    } else {
      const installed = await plugins.install(context, spec!, install?.allow);
      const label = installed.name + '@' + installed.version + ' (' + installed.pluginId + ')';
      const channel = plugins
        .catalog(context)
        .some(({ manifest }) => manifest.id === installed.pluginId && manifest.kind === 'channel');
      text = zh
        ? '已安装并启用 ' +
          label +
          (channel ? '。请前往「设置 → 连接器」查看或添加连接。' : '，现在就可以使用。')
        : 'Installed and enabled ' +
          label +
          (channel
            ? '. Open Settings → Connections to review or add a connection.'
            : '. It is ready to use.');
    }
  } catch (error) {
    const code = error instanceof ApplicationError ? error.code : 'unavailable';
    if (code === 'plugin_upgrade_required') {
      text = zh
        ? '请卸载旧版远程连接插件，改用「设置 → 多端连接」中的内置功能。'
        : 'Remove the legacy connector and use Settings → Multi-device.';
    } else if (update) {
      text = zh
        ? '插件更新请求失败（' + code + '）。'
        : 'Plugin update request failed (' + code + ').';
    } else if (uninstall) {
      if (code === 'conflict' && !uninstall.by)
        text = zh
          ? uninstall.target + ' 同时匹配插件 ID 和包名。请用 --id 或 --package 指定卸载对象。'
          : uninstall.target +
            ' matches both a plugin ID and a package name. Specify --id or --package.';
      else if (code === 'forbidden')
        text = zh ? '系统内置插件无法卸载。' : 'Built-in system plugins cannot be uninstalled.';
      else
        text = zh
          ? '插件 ' + uninstall.target + ' 卸载失败（' + code + '）。'
          : 'Could not uninstall ' + uninstall.target + ' (' + code + ').';
    } else if (error instanceof PluginPermissionError) {
      text =
        (zh ? '请核对权限后执行 ' : 'Review permissions before running ') +
        'hh install ' +
        spec +
        ' --allow=' +
        error.permissions.join(',');
    } else if (error instanceof PluginRuntimeCompatibilityError) {
      text = zh
        ? `${spec} 需要 Runtime API ${error.required}，当前是 ${pluginRuntimeApiVersion}。`
        : error.message;
    } else {
      text = zh
        ? '插件 ' + spec + ' 安装失败（' + code + '）。'
        : 'Could not install ' + spec + ' (' + code + ').';
    }
  }
  const { messageKey, sourceRef } = commandReceipt(receipt.message.messageId);
  await conversations.appendExternalMessage(context, {
    conversationId: input.conversationId,
    messageKey,
    text,
    sourceRef,
    transcriptOnly: true,
  });
}
