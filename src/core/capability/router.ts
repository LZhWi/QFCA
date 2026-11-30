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
    const candidates = this.drivers.capabilities.list(request.capabilityId, request.driverId)
      .filter(capability => (capability.supported || capability.snapshotError) && capability.operations.some(operation => operation.name === request.operation));
    if (!candidates.length) return { ok: false, error: { code: "unsupported" } };
    if (candidates.length > 1) return { ok: false, error: { code: "conflict" } };
    const capability = candidates[0];
    if (capability.snapshotError) return { ok: false, error: { code: "driver-error" } };
    if (!capability.authorized) return { ok: false, error: { code: "unauthorized" } };
    if (!capability.available) return { ok: false, error: { code: "unavailable" } };
    const operation = capability.operations.find(operation => operation.name === request.operation)!;
    try {
      if (!operation.validateInput(request.input)) return { ok: false, error: { code: "invalid-input" } };
    } catch {
      return { ok: false, error: { code: "driver-error" } };
    }
    try {
      const value = await this.drivers.invoke(capability.driverId, { capabilityId: capability.id, method: operation.name, payload: request.input });
      return { ok: true, value };
    } catch (error) {
      return { ok: false, error: { code: error instanceof UnsupportedDriverOperationError ? "unsupported" : "driver-error" } };
    }
  }
}
