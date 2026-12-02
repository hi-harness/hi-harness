export interface NativeCollectorOptions {
  appPath: string;
  dataDirectory: string;
  url: string;
  token: string;
  agentId?: string;
  connectionId: string;
  deviceId: string;
  selfTest?: boolean;
  showUI?: boolean;
  verification?: boolean;
}
