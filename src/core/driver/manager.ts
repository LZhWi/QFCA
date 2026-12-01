import { CapabilityRegistry } from "../capability/registry";
import { DriverUnavailableError, DriverUnauthorizedError, UnsupportedDriverOperationError, isDriverStatus, type Driver, type DriverOperation, type DriverStatus } from "./types";

interface Entry {
  driver: Driver;
  state: "stopped" | "started" | "cleanup-pending";
  lifecycle: Promise<unknown>;
  pendingStops: number;
}

/** Each driver owns its resources and has an independent lifecycle queue. */
export class DriverManager {
  private readonly registry = new CapabilityRegistry();
  get capabilities(): Pick<CapabilityRegistry, "list"> { return this.registry; }
  private readonly entries = new Map<string, Entry>();

  register(driver: Driver): void {
    if (this.entries.has(driver.id)) throw new Error(`Duplicate driver: ${driver.id}`);
    const entry: Entry = { driver, state: "stopped", lifecycle: Promise.resolve(), pendingStops: 0 };
    this.registry.register(driver, () => this.isAvailable(entry));
    this.entries.set(driver.id, entry);
  }

  getDriver(id: string): Driver | undefined { return this.entries.get(id)?.driver; }

  getStatus(id: string): DriverStatus | null {
    const entry = this.entries.get(id);
    if (!entry) return null;
    const status = entry.driver.getStatus();
    return isDriverStatus(status) ? { ...status, available: status.available && this.acceptsOperations(entry) } : null;
  }

  private entry(id: string): Entry {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`Unknown driver: ${id}`);
    return entry;
  }

  private acceptsOperations(entry: Entry): boolean {
    return entry.state === "started" && entry.pendingStops === 0;
  }

  private isAvailable(entry: Entry): boolean {
    if (!this.acceptsOperations(entry)) return false;
    try {
      const status = entry.driver.getStatus();
      // Reading driver status may synchronously request a stop; check lifecycle again.
      return status !== null && typeof status === "object" && status.available === true && this.acceptsOperations(entry);
    } catch { return false; }
  }

  private async cleanup(entry: Entry): Promise<void> {
    entry.state = "cleanup-pending";
    await entry.driver.stop();
    entry.state = "stopped";
  }

  startDriver(id: string): Promise<DriverStatus> {
    const entry = this.entry(id);
    const next = entry.lifecycle.then(async () => {
      if (entry.state === "cleanup-pending") throw new Error("Driver cleanup pending");
      const alreadyStarted = entry.state === "started";
      const status = alreadyStarted ? entry.driver.getStatus() : await entry.driver.start();
      try {
        if (!isDriverStatus(status)) throw new Error("Invalid driver startup status");
      } catch (error) {
        // A fulfilled new start can own resources even when its snapshot is invalid.
        if (!alreadyStarted) await this.cleanup(entry);
        throw error;
      }
      entry.state = "started";
      return status;
    });
    entry.lifecycle = next.catch(() => undefined);
    return next;
  }

  quiesceDriver(id: string): Promise<void> {
    const entry = this.entry(id);
    const next = entry.lifecycle.then(() => entry.driver.quiesce());
    entry.lifecycle = next.catch(() => undefined);
    return next;
  }

  stopDriver(id: string): Promise<void> {
    const entry = this.entry(id);
    entry.pendingStops++;
    const next = entry.lifecycle.then(() => {
      // Preserve driver-specific cleanup/notifications even before start or on repeat stop.
      return this.cleanup(entry);
    }).finally(() => { entry.pendingStops--; });
    entry.lifecycle = next.catch(() => undefined);
    return next;
  }

  /** Final runtime cleanup, after callers have drained lifecycle requests. */
  async disposeDriver(id: string): Promise<void> {
    await this.stopDriver(id);
    this.entries.delete(id);
    this.registry.unregister(id);
  }

  /** Route dispatch refreshes the selected capability and lifecycle after input validation. */
  invokeAvailable(id: string, operation: DriverOperation, validatedVersion: number): unknown {
    const entry = this.entries.get(id);
    if (!entry || !this.acceptsOperations(entry)) throw new DriverUnavailableError();
    const invoke = entry.driver.invoke;
    // Refresh only the previously selected provider; do not reroute on a state change.
    const [capability] = this.registry.list(operation.capabilityId, id);
    if (capability?.snapshotError) throw new Error("Invalid driver capability snapshot");
    if (!capability?.supported || capability.version !== validatedVersion
      || !capability.operations.some(descriptor => descriptor.name === operation.method)) {
      throw new UnsupportedDriverOperationError();
    }
    if (!capability.authorized) throw new DriverUnauthorizedError();
    if (!capability.available || !this.acceptsOperations(entry)) throw new DriverUnavailableError();
    return Reflect.apply(invoke, entry.driver, [operation]);
  }

  /** Legacy dispatch only; IPC 1.0 retains its existing gates. */
  invoke(id: string, operation: DriverOperation): unknown {
    return this.entry(id).driver.invoke(operation);
  }
}
