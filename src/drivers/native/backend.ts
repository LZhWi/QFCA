/** Normalized by a backend adapter; native handles and protocol-specific fields stay behind this boundary. */
export interface NativeMessageEvent {
  accountId: string;
  peerId: string;
  /** Stable across redelivery, unique within the peer conversation. */
  messageId: string;
  text: string;
  timestampMs: number;
}

export interface NativeSendRequest {
  operationId: string;
  connectionEpoch: number;
  peerId: string;
  text: string;
}

export type NativeSendReceipt = { operationId: string; submissionId: string } & (
  | { success: true; messageId: string }
  | { success: false } // Definitive failure only.
);

export interface NativeBackend {
  /** Reports the actual signed-in identity. Each start has its own listener generation. */
  start(): Promise<{ accountId: string }>;
  /** May run while start is pending. Cancel that attempt and release its resources before resolving. */
  stop(): Promise<void>;
  /** Acceptance only. The submission ID must be unique for this connection. */
  sendPrivateText(request: NativeSendRequest): Promise<{ submissionId: string }>;
  onMessage(listener: (message: NativeMessageEvent) => Promise<void>): () => void;
  /** A receipt can precede resolution of sendPrivateText. Echo the original operation ID. */
  onSendReceipt(listener: (receipt: NativeSendReceipt) => void): () => void;
  /** A dropped connection or identity change ends this generation before any new traffic. */
  onDisconnect(listener: () => void): () => void;
}
