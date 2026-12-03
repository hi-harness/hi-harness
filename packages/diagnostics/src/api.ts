import type {
  DiagnosticArchive,
  DiagnosticRange,
  DiagnosticWarningCode,
  JsonValue,
  RequestContext,
} from '@hh/contracts';
import type { StorageService } from '@hh/storage';
import type { ChannelDiagnostic } from '@hh/contracts';

export interface DiagnosticService {
  status(context: RequestContext): import('@hh/contracts').DiagnosticUploadStatus;
  startUpload(context: RequestContext, input: unknown): import('@hh/contracts').DiagnosticUpload;
  export(context: RequestContext, input: unknown, signal?: AbortSignal): Promise<DiagnosticArchive>;
}

export interface DiagnosticOptions {
  storage: StorageService;
  /** Trusted distribution adapter. File lifetime ends when this promise settles. No automatic retry. */
  upload?(
    context: RequestContext,
    id: string,
    file: DiagnosticUploadFile,
    progress: (uploadedBytes: number) => void,
  ): Promise<{ objectKey: string }>;
  /** Safe runtime summaries; does not wait for collectors or expose source checkpoints. */
  channels?(context: RequestContext): Promise<readonly ChannelDiagnostic[]>;
  /** Trusted account lookup for archive naming; absent for scope-only service hosts. */
  accountUsername?(context: RequestContext): Promise<string | undefined>;
  /** Trusted desktop host paths, never supplied by HTTP or a model. */
  logPath?: string;
  build?: JsonValue;
  decisionProvider?: string;
}

export type { DiagnosticRange };

export interface DiagnosticUploadFile {
  path: string;
  filename: string;
  bytes: number;
  contentMd5: string;
  warnings: string[];
  warningCodes: DiagnosticWarningCode[];
}

/** 发行在 Runtime 侧注册；同一事故的文件必须按固定对象键幂等写入。 */
export interface DesktopDiagnosticReporter {
  upload(
    context: RequestContext,
    report: import('@hh/contracts').DesktopDiagnosticReport,
  ): Promise<void>;
  /** 仅准备发送动作；null 表示跳过，undefined 表示身份暂未就绪，持久记录尝试后才执行动作。 */
  prepareNotification?(
    context: RequestContext,
    report: import('@hh/contracts').DesktopDiagnosticReport,
  ): Promise<(() => Promise<boolean>) | null | undefined>;
}
