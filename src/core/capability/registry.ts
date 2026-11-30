import type { Driver } from "../driver/types";
import type { CapabilityDescriptor, OperationDescriptor } from "./types";

interface Provider {
  driver: Driver;
  isAvailable: () => boolean;
  lastValid: readonly CapabilityDescriptor[];
}

/** Retained ownership is not proof that a failed provider is ready or authorized. */
export interface CapabilitySnapshot extends CapabilityDescriptor {
  readonly snapshotError?: true;
}

/** Query live driver snapshots, retaining validated ownership if one provider fails. */
export class CapabilityRegistry {
  private readonly providers = new Map<string, Provider>();

  register(driver: Driver, isAvailable: () => boolean): void {
    if (this.providers.has(driver.id)) throw new Error(`Duplicate capability provider: ${driver.id}`);
    const lastValid = this.read(driver);
    this.providers.set(driver.id, { driver, isAvailable, lastValid });
  }

  unregister(driverId: string): void { this.providers.delete(driverId); }

  private read(driver: Driver): readonly CapabilityDescriptor[] {
    const capabilities = driver.getCapabilities();
    if (!Array.isArray(capabilities)) throw new Error(`Invalid capabilities for driver: ${driver.id}`);
    const ids = new Set<string>();
    const snapshot: CapabilityDescriptor[] = [];
    for (const capability of capabilities) {
      // Capture interface fields once, including prototype getters, before validating them.
      const { id, driverId, version, supported, available, authorized, operations } = capability;
      if (typeof id !== "string" || driverId !== driver.id || ids.has(id) || !Number.isFinite(version)
        || typeof supported !== "boolean" || typeof available !== "boolean" || typeof authorized !== "boolean"
        || !Array.isArray(operations)) throw new Error(`Invalid or duplicate capability: ${id} (${driver.id})`);
      ids.add(id);
      const names = new Set<string>();
      const operationSnapshots: OperationDescriptor[] = [];
      for (const operation of operations) {
        const { name, validateInput } = operation;
        if (typeof name !== "string" || typeof validateInput !== "function" || names.has(name)) throw new Error(`Invalid or duplicate operation: ${name} (${id})`);
        names.add(name);
        operationSnapshots.push({ name, validateInput: validateInput.bind(operation) });
      }
      snapshot.push({ id, driverId, version, supported, available, authorized, operations: operationSnapshots });
    }
    return snapshot;
  }

  list(capabilityId?: string, driverId?: string): CapabilitySnapshot[] {
    const result: CapabilitySnapshot[] = [];
    for (const [id, provider] of this.providers) {
      if (driverId !== undefined && id !== driverId) continue;
      let available = false, snapshotError = false;
      try {
        provider.lastValid = this.read(provider.driver);
        // Refresh connection status after reading the capability snapshot.
        available = provider.isAvailable();
      } catch {
        // Keep the last validated provider/operation identities for conflict detection.
        // Never reuse stale availability or authorization when a snapshot fails.
        snapshotError = true;
      }
      for (const capability of provider.lastValid) {
        if (capabilityId !== undefined && capability.id !== capabilityId) continue;
        result.push({ ...capability, available: !snapshotError && capability.supported && capability.available && available,
          authorized: !snapshotError && capability.authorized,
          ...(snapshotError ? { snapshotError: true as const } : {}),
          operations: capability.operations.map(operation => ({ ...operation })) });
      }
    }
    return result;
  }
}
