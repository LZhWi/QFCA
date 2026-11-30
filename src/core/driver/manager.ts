import type { QqBackendStatus } from "../../contract";
import type { Driver, DriverOperation } from "./types";

interface Entry {
  driver: Driver;
  started: boolean;
  lifecycle: Promise<unknown>;
}

/** Each driver owns its resources and has an independent lifecycle queue. */
export class DriverManager {
  private readonly entries = new Map<string, Entry>();

  register(driver: Driver): void {
    if (this.entries.has(driver.id)) throw new Error(`Duplicate driver: ${driver.id}`);
    this.entries.set(driver.id, { driver, started: false, lifecycle: Promise.resolve() });
  }

  getDriver(id: string): Driver | undefined { return this.entries.get(id)?.driver; }

  private entry(id: string): Entry {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`Unknown driver: ${id}`);
    return entry;
  }

  startDriver(id: string): Promise<QqBackendStatus> {
    const entry = this.entry(id);
    const next = entry.lifecycle.then(async () => {
      if (entry.started) return entry.driver.getStatus();
      const status = await entry.driver.start();
      entry.started = true;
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
    const next = entry.lifecycle.then(() => {
      entry.started = false;
      // Preserve driver-specific cleanup/notifications even before start or on repeat stop.
      return entry.driver.stop();
    });
    entry.lifecycle = next.catch(() => undefined);
    return next;
  }

  /** Final runtime cleanup, after callers have drained lifecycle requests. */
  async disposeDriver(id: string): Promise<void> {
    await this.stopDriver(id);
    this.entries.delete(id);
  }

  invoke(id: string, operation: DriverOperation): unknown {
    return this.entry(id).driver.invoke(operation);
  }
}
