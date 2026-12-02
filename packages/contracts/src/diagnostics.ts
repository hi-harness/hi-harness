/** Local, user-requested diagnostic export for one account/Agent. */
export interface DiagnosticRange {
  from: string;
  to: string;
}

export type DiagnosticWarningCode = 'runtime_logs_unavailable' | 'runtime_logs_missing_timestamps';

export interface DiagnosticArchive {
  filename: string;
  archiveBase64: string;
  bytes: number;
  warnings: string[];
  warningCodes?: DiagnosticWarningCode[];
}

/** Runtime-owned upload; no credentials, local paths or signed URLs reach the renderer. */
export interface DiagnosticUpload {
  id: string;
  range: DiagnosticRange;
  state: 'preparing' | 'uploading' | 'succeeded' | 'failed';
  filename?: string;
  bytes: number;
  uploadedBytes: number;
  warnings: string[];
  warningCodes?: DiagnosticWarningCode[];
  objectKey?: string;
  error?: string;
}

export interface DiagnosticUploadStatus {
  available: boolean;
  upload: DiagnosticUpload | null;
}

/** 桌面已脱敏的自动异常材料。版本、系统和时间均来自采集设备。 */
export interface DesktopDiagnosticReport {
  formatVersion: 1;
  encoding: 'json';
  id: string;
  kind: 'runtime_exit' | 'native_crash' | 'native_incident' | 'performance_incident';
  capturedAt: string;
  deviceId: string;
  os: { release: string; arch: string; name?: string | undefined; version?: string | undefined };
  payload: Record<string, import('./common.js').JsonValue>;
}

/** 旧桌面队列已完成的交付；随接收请求提交，不发送给外部目的地。 */
export interface DesktopDiagnosticSubmission extends DesktopDiagnosticReport {
  delivery?: {
    file?: 'delivered';
    notification?: 'attempted';
    previousUploadBudget?: { day: number; bytes: number };
  };
}
