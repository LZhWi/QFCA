import type { DriverManager } from "../driver/manager";
import { DriverUnavailableError, DriverUnauthorizedError, UnsupportedDriverOperationError } from "../driver/types";

export interface OperationRequest {
  capabilityId: string;
  operation: string;
  input: unknown;
  driverId?: string;
  capabilityVersion?: number;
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
      const { capabilityId, operation, input, driverId, capabilityVersion } = request;
      snapshot = { capabilityId, operation, input, driverId, capabilityVersion };
    } catch {
      return { ok: false, error: { code: "invalid-input" } };
    }
    if (typeof snapshot.capabilityId !== "string" || !snapshot.capabilityId.trim()
      || typeof snapshot.operation !== "string" || !snapshot.operation.trim()
      || (snapshot.driverId !== undefined && (typeof snapshot.driverId !== "string" || !snapshot.driverId.trim()))) {
      return { ok: false, error: { code: "invalid-input" } };
    }
    const candidates = this.drivers.capabilities.list(snapshot.capabilityId, snapshot.driverId)
      .filter(capability => (capability.supported || capability.snapshotError) && capability.operations.some(operation => operation.name === snapshot.operation));
    if (!candidates.length) return { ok: false, error: { code: "unsupported" } };
    if (candidates.length > 1) return { ok: false, error: { code: "conflict" } };
    const capability = candidates[0];
    if (snapshot.capabilityVersion !== undefined && capability.version !== snapshot.capabilityVersion) return { ok: false, error: { code: "unsupported" } };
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
      const value = await this.drivers.invokeAvailable(capability.driverId, { capabilityId: capability.id, method: operation.name, payload: snapshot.input }, capability.version);
      return { ok: true, value };
    } catch (error) {
      if (error instanceof DriverUnavailableError) return { ok: false, error: { code: "unavailable" } };
      if (error instanceof DriverUnauthorizedError) return { ok: false, error: { code: "unauthorized" } };
      return { ok: false, error: { code: error instanceof UnsupportedDriverOperationError ? "unsupported" : "driver-error" } };
    }
  }
}
