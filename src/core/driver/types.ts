import type { CapabilityDescriptor } from "../capability/types";

/** Adapter metadata is opaque to the core (e.g. a legacy IPC snapshot). */
export interface DriverStatus<Details = unknown> {
  available: boolean;
  details?: Details;
}

/** A method/payload pair can be narrowed using a driver-owned payload map. */
export type DriverOperation<Payloads extends object = Record<string, unknown>> = {
  [K in keyof Payloads & string]: { capabilityId: string; method: K; payload: Payloads[K] }
}[keyof Payloads & string];

export function isDriverStatus(value: unknown): value is DriverStatus {
  return value !== null && typeof value === "object" && typeof (value as DriverStatus).available === "boolean";
}

export class UnsupportedDriverOperationError extends Error {}
export class DriverUnavailableError extends Error {}
export class DriverUnauthorizedError extends Error {}

export interface Driver {
  readonly id: string;
  /** A rejected start rolls back its own partial initialization. Null indicates an invalid fulfilled snapshot requiring manager cleanup. */
  start(): Promise<DriverStatus | null>;
  getStatus(): DriverStatus | null;
  /** Return a valid snapshot even when stopped/disconnected; do not perform I/O here. */
  getCapabilities(): readonly CapabilityDescriptor[];
  quiesce(): void;
  /** Idempotent resource cleanup; repeated calls may publish status/capability resets. */
  stop(): Promise<void>;
  invoke(operation: DriverOperation): unknown;
}
