import type { DriverManager } from "../driver/manager";
import { UnsupportedDriverOperationError } from "../driver/types";

export interface OperationRequest {
  capabilityId: string;
  operation: string;
  input: unknown;
  driverId?: string;
}

export type OperationResult = { ok: true; value: unknown } | {
  ok: false; error: { code: "unsupported" | "unavailable" | "unauthorized" | "conflict" | "invalid-input" | "driver-error" };
};

/** Explicit provider selection is required for ambiguous supported operations. */
export class OperationRouter {
  constructor(private readonly drivers: DriverManager) {}

  async invoke(request: OperationRequest): Promise<OperationResult> {
    // Read each request field once; resolution, validation and dispatch must agree.
    let snapshot: OperationRequest;
    try {
      const { capabilityId, operation, input, driverId } = request;
      snapshot = { capabilityId, operation, input, driverId };
    } catch {
      return { ok: false, error: { code: "invalid-input" } };
    }
    const candidates = this.drivers.capabilities.list(snapshot.capabilityId, snapshot.driverId)
      .filter(capability => (capability.supported || capability.snapshotError) && capability.operations.some(operation => operation.name === snapshot.operation));
    if (!candidates.length) return { ok: false, error: { code: "unsupported" } };
    if (candidates.length > 1) return { ok: false, error: { code: "conflict" } };
    const capability = candidates[0];
    if (capability.snapshotError) return { ok: false, error: { code: "driver-error" } };
    if (!capability.authorized) return { ok: false, error: { code: "unauthorized" } };
    if (!capability.available) return { ok: false, error: { code: "unavailable" } };
    const operation = capability.operations.find(operation => operation.name === snapshot.operation)!;
    try {
      if (!operation.validateInput(snapshot.input)) return { ok: false, error: { code: "invalid-input" } };
    } catch {
      return { ok: false, error: { code: "driver-error" } };
    }
    try {
      const value = await this.drivers.invoke(capability.driverId, { capabilityId: capability.id, method: operation.name, payload: snapshot.input });
      return { ok: true, value };
    } catch (error) {
      return { ok: false, error: { code: error instanceof UnsupportedDriverOperationError ? "unsupported" : "driver-error" } };
    }
  }
}
