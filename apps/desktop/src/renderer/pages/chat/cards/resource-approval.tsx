import { t } from '../../../i18n/locale.js';
export function ResourceApprovalDetails({ details }: { details: unknown }) {
  const value = details && typeof details === 'object' ? (details as Record<string, unknown>) : {};
  const rawCommand = typeof value.command === 'string' ? value.command : '';
  // 移除服务端附加的旧授权说明，工具调用原文不作解析。
  const command = rawCommand.split('\n\n本次同意还将授权以下资源，仅在当前任务有效：\n')[0];
  return (
    <div className="approval-details">
      <code>{command || t('desktop.resourceApproval.noCommand')}</code>
    </div>
  );
}
