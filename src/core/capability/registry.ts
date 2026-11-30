import type { Driver } from "../driver/types";
import type { CapabilityDescriptor } from "./types";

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
    const ids = new Set<string>();
    for (const capability of capabilities) {
      if (capability.driverId !== driver.id || ids.has(capability.id)) throw new Error(`Invalid or duplicate capability: ${capability.id} (${driver.id})`);
      ids.add(capability.id);
      const operations = new Set<string>();
      for (const operation of capability.operations) {
        if (operations.has(operation.name)) throw new Error(`Duplicate operation: ${operation.name} (${capability.id})`);
        operations.add(operation.name);
      }
    }
    return capabilities.map(capability => ({ ...capability, operations: capability.operations.map(operation => ({ ...operation })) }));
  }

  list(capabilityId?: string, driverId?: string): CapabilitySnapshot[] {
    const result: CapabilitySnapshot[] = [];
    for (const [id, provider] of this.providers) {
      if (driverId !== undefined && id !== driverId) continue;
      let available = false, snapshotError = false;
      try {
        available = provider.isAvailable();
        provider.lastValid = this.read(provider.driver);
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
