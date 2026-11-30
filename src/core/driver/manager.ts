import { validateResponsePayload, type QqBackendStatus } from "../../contract";
import type { Driver, DriverOperation } from "./types";

interface Entry {
  driver: Driver;
  state: "stopped" | "started" | "cleanup-pending";
  lifecycle: Promise<unknown>;
}

/** Each driver owns its resources and has an independent lifecycle queue. */
export class DriverManager {
  private readonly entries = new Map<string, Entry>();

  register(driver: Driver): void {
    if (this.entries.has(driver.id)) throw new Error(`Duplicate driver: ${driver.id}`);
    this.entries.set(driver.id, { driver, state: "stopped", lifecycle: Promise.resolve() });
  }

  getDriver(id: string): Driver | undefined { return this.entries.get(id)?.driver; }

  private entry(id: string): Entry {
    const entry = this.entries.get(id);
    if (!entry) throw new Error(`Unknown driver: ${id}`);
    return entry;
  }

  private async cleanup(entry: Entry): Promise<void> {
    entry.state = "cleanup-pending";
    await entry.driver.stop();
    entry.state = "stopped";
  }

  startDriver(id: string): Promise<QqBackendStatus> {
    const entry = this.entry(id);
    const next = entry.lifecycle.then(async () => {
      if (entry.state === "cleanup-pending") throw new Error("Driver cleanup pending");
      const alreadyStarted = entry.state === "started";
      const status = alreadyStarted ? entry.driver.getStatus() : await entry.driver.start();
      try {
        if (!validateResponsePayload("start", status)) throw new Error("Invalid driver startup status");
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
    const next = entry.lifecycle.then(() => {
      // Preserve driver-specific cleanup/notifications even before start or on repeat stop.
      return this.cleanup(entry);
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
