import type { QqBackendStatus, QqRequestPayloads } from "../../contract";

/** Internal, already validated operations; no new IPC methods or arbitrary actions. */
type DriverMethod = "send" | "mediaBeginUpload" | "mediaWrite" | "mediaRead" | "mediaRelease";
export type DriverOperation = { [K in DriverMethod]: { method: K; payload: QqRequestPayloads[K] } }[DriverMethod];

export class UnsupportedDriverOperationError extends Error {}

export interface Driver {
  readonly id: string;
  /** A rejected start rolls back its own partial initialization; a fulfilled start is managed by the caller. */
  start(): Promise<QqBackendStatus>;
  getStatus(): QqBackendStatus;
  quiesce(): void;
  /** Idempotent resource cleanup; repeated calls may publish status/capability resets. */
  stop(): Promise<void>;
  invoke(operation: DriverOperation): unknown;
}
