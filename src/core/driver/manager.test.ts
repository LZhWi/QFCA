import { describe, expect, it, vi } from "vitest";
import type { QqBackendStatus } from "../../contract";
import { DriverManager } from "./manager";
import type { Driver } from "./types";

function fixture(id: string) {
  let status: QqBackendStatus = { phase: "waiting-backend" };
  let active = false;
  const driver = {
    id,
    start: vi.fn(async () => { active = true; return status; }),
    getStatus: () => status,
    stop: vi.fn(async () => { active = false; status = { phase: "waiting-backend" }; }),
    quiesce: vi.fn(), invoke: vi.fn(),
  } satisfies Driver;
  return { driver, setStatus: (value: QqBackendStatus) => { status = value; }, isActive: () => active };
}

describe("DriverManager", () => {
  it("rejects duplicate registration without replacing the original driver", () => {
    const manager = new DriverManager();
    const { driver } = fixture("one");
    manager.register(driver);
    expect(() => manager.register(fixture("one").driver)).toThrow("Duplicate driver");
    expect(manager.getDriver("one")).toBe(driver);
  });

  it("serializes lifecycle per driver, avoids duplicate starts and returns current status", async () => {
    const manager = new DriverManager();
    const f = fixture("one");
    manager.register(f.driver);
    await Promise.all([manager.startDriver("one"), manager.startDriver("one")]);
    expect(f.driver.start).toHaveBeenCalledOnce();
    f.setStatus({ phase: "running", selfId: "10001", connectionEpoch: 2 });
    expect(await manager.startDriver("one")).toEqual({ phase: "running", selfId: "10001", connectionEpoch: 2 });
    expect(f.driver.start).toHaveBeenCalledOnce();
    await Promise.all([manager.stopDriver("one"), manager.stopDriver("one")]);
    expect(f.isActive()).toBe(false);
    await manager.startDriver("one");
    expect(f.isActive()).toBe(true);
    expect(f.driver.start).toHaveBeenCalledTimes(2);
    await manager.disposeDriver("one");
    expect(manager.getDriver("one")).toBeUndefined();
  });

  it("isolates a failed startup and permits retry without affecting another driver", async () => {
    const manager = new DriverManager();
    const one = fixture("one"), two = fixture("two");
    one.driver.start.mockRejectedValueOnce(new Error("startup failed"));
    manager.register(one.driver);
    manager.register(two.driver);
    const results = await Promise.allSettled([manager.startDriver("one"), manager.startDriver("two")]);
    expect(results.map((result) => result.status)).toEqual(["rejected", "fulfilled"]);
    expect(one.isActive()).toBe(false);
    expect(two.isActive()).toBe(true);
    await manager.startDriver("one");
    expect(one.driver.start).toHaveBeenCalledTimes(2);
    await manager.stopDriver("one");
    expect(two.isActive()).toBe(true);
    await manager.stopDriver("two");
  });

  it("quiesces after a queued start rather than reopening inbound reception", async () => {
    const manager = new DriverManager();
    const f = fixture("one");
    let accepting = false;
    const trace: string[] = [];
    f.driver.start.mockImplementation(async () => {
      trace.push("start"); accepting = true; return { phase: "waiting-backend" };
    });
    f.driver.quiesce.mockImplementation(() => { trace.push("quiesce"); accepting = false; });
    f.driver.stop.mockImplementation(async () => { trace.push("stop"); });
    manager.register(f.driver);
    const started = manager.startDriver("one");
    const quiesced = manager.quiesceDriver("one");
    await Promise.all([started, quiesced]);
    expect(trace).toEqual(["start", "quiesce"]);
    expect(accepting).toBe(false);
    await manager.stopDriver("one");
    expect(trace).toEqual(["start", "quiesce", "stop"]);
  });

  it("propagates a failed stop and permits cleanup to be retried", async () => {
    const manager = new DriverManager();
    const f = fixture("one");
    manager.register(f.driver);
    await manager.startDriver("one");
    f.driver.stop.mockRejectedValueOnce(new Error("stop failed"));
    await expect(manager.stopDriver("one")).rejects.toThrow("stop failed");
    expect(f.isActive()).toBe(true);
    await expect(manager.startDriver("one")).rejects.toThrow("cleanup");
    expect(f.driver.start).toHaveBeenCalledOnce();
    await manager.stopDriver("one");
    expect(f.isActive()).toBe(false);
    await manager.startDriver("one");
    expect(f.isActive()).toBe(true);
    expect(f.driver.start).toHaveBeenCalledTimes(2);
    await manager.disposeDriver("one");
    expect(f.isActive()).toBe(false);
  });

  it("does not restart a driver with resources left by a failed disposal", async () => {
    const manager = new DriverManager();
    const f = fixture("one");
    const other = fixture("two");
    let resources = 0;
    f.driver.start.mockImplementation(async () => { resources++; return { phase: "waiting-backend" }; });
    f.driver.stop.mockImplementation(async () => { resources--; });
    manager.register(f.driver);
    manager.register(other.driver);
    await manager.startDriver("one");
    f.driver.stop.mockRejectedValueOnce(new Error("stop failed"));
    await expect(manager.disposeDriver("one")).rejects.toThrow("stop failed");
    expect(manager.getDriver("one")).toBe(f.driver);
    await expect(manager.startDriver("one")).rejects.toThrow("cleanup");
    expect(resources).toBe(1);
    await manager.startDriver("two");
    expect(other.isActive()).toBe(true);
    await manager.disposeDriver("one");
    expect(resources).toBe(0);
    expect(manager.getDriver("one")).toBeUndefined();
    await manager.disposeDriver("two");
  });

  it("cleans up an invalid new startup before executing an already queued retry", async () => {
    const manager = new DriverManager();
    const f = fixture("one");
    const trace: string[] = [];
    let resources = 0;
    f.driver.start.mockImplementationOnce(async () => {
      trace.push("invalid start"); resources++;
      return { phase: "running", selfId: "10001", connectionEpoch: -1 };
    }).mockImplementationOnce(async () => {
      trace.push("retry"); resources++;
      expect(resources).toBe(1);
      return { phase: "waiting-backend" };
    });
    f.driver.stop.mockImplementation(async () => {
      await Promise.resolve();
      trace.push("cleanup"); resources--;
    });
    manager.register(f.driver);
    const results = await Promise.allSettled([manager.startDriver("one"), manager.startDriver("one")]);
    expect(results.map(result => result.status)).toEqual(["rejected", "fulfilled"]);
    expect(trace).toEqual(["invalid start", "cleanup", "retry"]);
    expect(resources).toBe(1);
    await manager.disposeDriver("one");
    expect(resources).toBe(0);
  });

  it("blocks restart if cleaning up an invalid startup fails, until cleanup succeeds", async () => {
    const manager = new DriverManager();
    const f = fixture("one");
    let resources = 0;
    f.driver.start.mockImplementationOnce(async () => {
      resources++; return { phase: "running", selfId: "10001", connectionEpoch: -1 };
    }).mockImplementationOnce(async () => { resources++; return { phase: "waiting-backend" }; });
    f.driver.stop.mockRejectedValueOnce(new Error("cleanup failed"))
      .mockImplementation(async () => { resources--; });
    manager.register(f.driver);
    await expect(manager.startDriver("one")).rejects.toThrow("cleanup failed");
    expect(resources).toBe(1);
    await expect(manager.startDriver("one")).rejects.toThrow("cleanup pending");
    expect(f.driver.start).toHaveBeenCalledOnce();
    await manager.stopDriver("one");
    expect(resources).toBe(0);
    await manager.startDriver("one");
    expect(resources).toBe(1);
    await manager.disposeDriver("one");
    expect(resources).toBe(0);
  });

  it("does not stop an existing running driver when a repeated status query is invalid", async () => {
    const manager = new DriverManager();
    const f = fixture("one");
    manager.register(f.driver);
    await manager.startDriver("one");
    f.setStatus({ phase: "running", selfId: "10001", connectionEpoch: -1 });
    await expect(manager.startDriver("one")).rejects.toThrow("Invalid driver startup status");
    expect(f.driver.stop).not.toHaveBeenCalled();
    expect(f.isActive()).toBe(true);
    f.setStatus({ phase: "running", selfId: "10001", connectionEpoch: 2 });
    expect(await manager.startDriver("one")).toMatchObject({ phase: "running", connectionEpoch: 2 });
    expect(f.driver.start).toHaveBeenCalledOnce();
    await manager.disposeDriver("one");
  });
});
