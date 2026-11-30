import type { Driver } from "../driver/types";
import type { CapabilityDescriptor } from "./types";

interface Provider {
  driver: Driver;
  isAvailable: () => boolean;
}

/** Query live driver snapshots rather than retaining stale connectivity/permission flags. */
export class CapabilityRegistry {
  private readonly providers = new Map<string, Provider>();

  register(driver: Driver, isAvailable: () => boolean): void {
    if (this.providers.has(driver.id)) throw new Error(`Duplicate capability provider: ${driver.id}`);
    this.read(driver);
    this.providers.set(driver.id, { driver, isAvailable });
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
    return capabilities;
  }

  list(capabilityId?: string, driverId?: string): CapabilityDescriptor[] {
    const result: CapabilityDescriptor[] = [];
    for (const [id, provider] of this.providers) {
      if (driverId !== undefined && id !== driverId) continue;
      const available = provider.isAvailable();
      for (const capability of this.read(provider.driver)) {
        if (capabilityId !== undefined && capability.id !== capabilityId) continue;
        result.push({ ...capability, available: capability.supported && capability.available && available,
          operations: capability.operations.map(operation => ({ ...operation })) });
      }
    }
    return result;
  }
}
