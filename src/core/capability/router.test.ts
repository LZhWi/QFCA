import { describe, expect, it, vi } from "vitest";
import { DriverManager } from "../driver/manager";
import { UnsupportedDriverOperationError, type Driver, type DriverOperation } from "../driver/types";
import type { CapabilityDescriptor } from "./types";
import { OperationRouter, type OperationRequest } from "./router";

function synthetic(id: string, capabilityId: string) {
  let connected = false, authorized = true, available = true, supported = true;
  const validateInput = (input: unknown): input is { query: string } =>
    typeof input === "object" && input !== null && typeof (input as { query?: unknown }).query === "string";
  const descriptor = (): CapabilityDescriptor => ({ id: capabilityId, driverId: id, version: 1, supported, available, authorized,
    operations: [{ name: "read", validateInput }] });
  const driver = {
    id, start: vi.fn(async () => { connected = true; return { available: connected }; }),
    getStatus: () => ({ available: connected }), getCapabilities: vi.fn(() => [descriptor()]),
    stop: vi.fn(async () => { connected = false; }), quiesce: vi.fn(),
    invoke: vi.fn((operation: DriverOperation) => ({ driver: id, ...operation })),
  } satisfies Driver;
  return { driver, connect: (value: boolean) => { connected = value; }, authorize: (value: boolean) => { authorized = value; },
    setAvailable: (value: boolean) => { available = value; }, support: (value: boolean) => { supported = value; } };
}

const input = { query: "hello" };
const call = (capabilityId: string, driverId?: string) => ({ capabilityId, operation: "read", input, driverId });
const error = (code: string) => ({ ok: false, error: { code } });

describe("Capability registry and operation routing", () => {
  it("registers distinct capabilities and routes the same operation name to the right driver", async () => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const first = synthetic("first", "messaging"), second = synthetic("second", "social");
    manager.register(first.driver); manager.register(second.driver);
    expect(manager.capabilities.list()).toMatchObject([{ driverId: "first", supported: true, available: false, authorized: true },
      { driverId: "second", supported: true, available: false, authorized: true }]);
    await Promise.all([manager.startDriver("first"), manager.startDriver("second")]);
    expect(manager.capabilities.list().map(c => c.available)).toEqual([true, true]);
    expect(await router.invoke(call("social"))).toEqual({ ok: true, value: { driver: "second", capabilityId: "social", method: "read", payload: input } });
    expect(first.driver.invoke).not.toHaveBeenCalled();
    expect(await router.invoke(call("messaging"))).toMatchObject({ ok: true, value: { driver: "first" } });
    expect(second.driver.invoke).toHaveBeenCalledOnce();
  });

  it("retains multiple providers without overwriting, rejects ambiguous operations, and supports explicit selection", async () => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const first = synthetic("first", "account"), second = synthetic("second", "account");
    manager.register(first.driver); manager.register(second.driver);
    await Promise.all([manager.startDriver("first"), manager.startDriver("second")]);
    expect(manager.capabilities.list("account").map(c => c.driverId)).toEqual(["first", "second"]);
    expect(await router.invoke(call("account"))).toEqual(error("conflict"));
    expect(first.driver.invoke).not.toHaveBeenCalled(); expect(second.driver.invoke).not.toHaveBeenCalled();
    expect(await router.invoke(call("account", "second"))).toMatchObject({ ok: true, value: { driver: "second" } });
    await manager.stopDriver("second");
    // Never silently fail over to another account/provider, even if only one is connected.
    expect(await router.invoke(call("account"))).toEqual(error("conflict"));
    expect(await router.invoke(call("account", "second"))).toEqual(error("unavailable"));
    await manager.disposeDriver("second");
    expect(await router.invoke(call("account"))).toMatchObject({ ok: true, value: { driver: "first" } });
  });

  it("reads the request operation once when checking multiple providers for conflicts", async () => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const first = synthetic("first", "account"), second = synthetic("second", "account");
    manager.register(first.driver); manager.register(second.driver);
    await Promise.all([manager.startDriver("first"), manager.startDriver("second")]);
    const operation = vi.fn(() => "read");
    const request = { ...call("account"), get operation() { return operation(); } };
    expect(await router.invoke(request)).toEqual(error("conflict"));
    expect(operation).toHaveBeenCalledOnce();
    expect(first.driver.invoke).not.toHaveBeenCalled(); expect(second.driver.invoke).not.toHaveBeenCalled();
  });

  it("dispatches the same captured input that the validator inspected", async () => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const first = synthetic("first", "account");
    const descriptor = first.driver.getCapabilities()[0];
    const validated = vi.fn((_value: unknown) => true);
    first.driver.getCapabilities.mockReturnValue([{ ...descriptor, operations: [{ name: "read", validateInput: validated }] }]);
    manager.register(first.driver);
    await manager.startDriver("first");
    const getInput = vi.fn(() => ({ query: "hello" }));
    const getOperation = vi.fn(() => "read");
    const getCapability = vi.fn(() => "account");
    const getDriver = vi.fn(() => "first");
    const request = { get input() { return getInput(); }, get operation() { return getOperation(); },
      get capabilityId() { return getCapability(); }, get driverId() { return getDriver(); } };
    expect(await router.invoke(request)).toMatchObject({ ok: true });
    expect(getInput).toHaveBeenCalledOnce(); expect(getOperation).toHaveBeenCalledOnce();
    expect(getCapability).toHaveBeenCalledOnce(); expect(getDriver).toHaveBeenCalledOnce();
    expect(validated).toHaveBeenCalledOnce(); expect(first.driver.invoke).toHaveBeenCalledOnce();
    expect(first.driver.invoke.mock.calls[0][0].payload).toBe(validated.mock.calls[0][0]);
  });

  it("returns invalid-input if a request field cannot be read", async () => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const first = synthetic("first", "account");
    manager.register(first.driver);
    await manager.startDriver("first");
    const request = { ...call("account"), get operation(): string { throw new Error("invalid request field"); } };
    expect(await router.invoke(request)).toEqual(error("invalid-input"));
    expect(first.driver.invoke).not.toHaveBeenCalled();
  });
  it("rejects malformed request selectors before consulting any capability provider", async () => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const first = synthetic("first", "account");
    manager.register(first.driver);
    await manager.startDriver("first");
    first.driver.getCapabilities.mockClear();
    const invalid = [
      { operation: "read", input }, { capabilityId: "account", input },
      { ...call("account"), capabilityId: 1 }, { ...call("account"), capabilityId: "" },
      { ...call("account"), operation: null }, { ...call("account"), operation: " " },
      { ...call("account"), driverId: null }, { ...call("account"), driverId: "" },
    ];
    for (const request of invalid) {
      expect(await router.invoke(request as unknown as OperationRequest)).toEqual(error("invalid-input"));
    }
    expect(first.driver.getCapabilities).not.toHaveBeenCalled();
    expect(first.driver.invoke).not.toHaveBeenCalled();
    expect(await router.invoke(call("account"))).toMatchObject({ ok: true });
  });

  it.each(["stop", "disconnect"] as const)("rechecks driver availability at dispatch after validation observes %s", async transition => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const first = synthetic("first", "account"), second = synthetic("second", "messaging");
    const descriptor = first.driver.getCapabilities()[0];
    let stopping: Promise<void> | undefined;
    const validateInput = vi.fn(() => {
      if (transition === "stop") stopping = manager.stopDriver("first");
      else first.connect(false);
      return true;
    });
    first.driver.getCapabilities.mockReturnValue([{ ...descriptor, operations: [{ name: "read", validateInput }] }]);
    manager.register(first.driver); manager.register(second.driver);
    await Promise.all([manager.startDriver("first"), manager.startDriver("second")]);
    expect(await router.invoke(call("account"))).toEqual(error("unavailable"));
    await stopping;
    expect(validateInput).toHaveBeenCalledOnce();
    expect(first.driver.invoke).not.toHaveBeenCalled();
    expect(await router.invoke(call("messaging"))).toMatchObject({ ok: true, value: { driver: "second" } });
  });
  it.each([
    ["authorized", "unauthorized"], ["available", "unavailable"], ["supported", "unsupported"],
  ] as const)("requires the selected capability to remain %s at dispatch", async (flag, code) => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const first = synthetic("first", "account"), second = synthetic("second", "account");
    second.support(false);
    const getCapabilities = first.driver.getCapabilities.getMockImplementation()!;
    const validateInput = vi.fn(() => {
      if (flag === "authorized") first.authorize(false);
      else if (flag === "available") first.setAvailable(false);
      else first.support(false);
      second.support(true);
      return true;
    });
    first.driver.getCapabilities.mockImplementation(() => getCapabilities().map(descriptor => ({
      ...descriptor, operations: [{ name: "read", validateInput }],
    })));
    manager.register(first.driver); manager.register(second.driver);
    await Promise.all([manager.startDriver("first"), manager.startDriver("second")]);
    expect(await router.invoke(call("account"))).toEqual(error(code));
    expect(validateInput).toHaveBeenCalledOnce();
    expect(first.driver.invoke).not.toHaveBeenCalled(); expect(second.driver.invoke).not.toHaveBeenCalled();
    expect(await router.invoke(call("account", "second"))).toMatchObject({ ok: true, value: { driver: "second" } });
  });

  it.each(["operation-removed", "snapshot-error"] as const)("rejects a selected capability with %s at dispatch", async transition => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const first = synthetic("first", "account");
    const descriptor = first.driver.getCapabilities()[0];
    const validateInput = vi.fn(() => {
      if (transition === "operation-removed") first.driver.getCapabilities.mockReturnValue([{ ...descriptor, operations: [] }]);
      else first.driver.getCapabilities.mockImplementation(() => { throw new Error("snapshot failed"); });
      return true;
    });
    first.driver.getCapabilities.mockReturnValue([{ ...descriptor, operations: [{ name: "read", validateInput }] }]);
    manager.register(first.driver);
    await manager.startDriver("first");
    expect(await router.invoke(call("account"))).toEqual(error(transition === "operation-removed" ? "unsupported" : "driver-error"));
    expect(first.driver.invoke).not.toHaveBeenCalled();
  });
  it("requires the validated capability version to remain current at dispatch", async () => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const first = synthetic("first", "account");
    const descriptor = first.driver.getCapabilities()[0];
    const validateV2 = vi.fn((value: unknown) => typeof value === "number");
    const validateV1 = vi.fn((value: unknown) => {
      first.driver.getCapabilities.mockReturnValue([{ ...descriptor, version: 2, operations: [{ name: "read", validateInput: validateV2 }] }]);
      return typeof value === "string";
    });
    first.driver.getCapabilities.mockReturnValue([{ ...descriptor, operations: [{ name: "read", validateInput: validateV1 }] }]);
    manager.register(first.driver);
    await manager.startDriver("first");
    expect(await router.invoke({ ...call("account"), input: "query" })).toEqual(error("unsupported"));
    expect(validateV1).toHaveBeenCalledOnce(); expect(validateV2).not.toHaveBeenCalled();
    expect(first.driver.invoke).not.toHaveBeenCalled();
    expect(await router.invoke({ ...call("account"), input: 1 })).toMatchObject({ ok: true, value: { payload: 1 } });
    expect(validateV2).toHaveBeenCalledOnce(); expect(first.driver.invoke).toHaveBeenCalledOnce();
  });

  it("checks connection status after the final capability snapshot is read", async () => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const first = synthetic("first", "account");
    manager.register(first.driver);
    await manager.startDriver("first");
    const getCapabilities = first.driver.getCapabilities.getMockImplementation()!;
    let reads = 0;
    first.driver.getCapabilities.mockImplementation(() => {
      if (++reads === 2) first.connect(false);
      return getCapabilities();
    });
    expect(await router.invoke(call("account"))).toEqual(error("unavailable"));
    expect(first.driver.invoke).not.toHaveBeenCalled();
    first.connect(true);
    expect(await router.invoke(call("account"))).toMatchObject({ ok: true });
    expect(first.driver.invoke).toHaveBeenCalledOnce();
  });
  it("honors a stop requested while refreshing status at dispatch", async () => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const first = synthetic("first", "account");
    manager.register(first.driver);
    await manager.startDriver("first");
    const getStatus = first.driver.getStatus;
    let reads = 0, stopping: Promise<void> | undefined;
    vi.spyOn(first.driver, "getStatus").mockImplementation(() => {
      const status = getStatus();
      if (++reads === 2) stopping = manager.stopDriver("first");
      return status;
    });
    expect(await router.invoke(call("account"))).toEqual(error("unavailable"));
    await stopping;
    expect(first.driver.invoke).not.toHaveBeenCalled();
    expect(first.driver.stop).toHaveBeenCalledOnce();
  });
  it("rejects duplicate capability ids within one driver without partial registration", () => {
    const manager = new DriverManager();
    const first = synthetic("first", "account");
    const descriptors = first.driver.getCapabilities();
    first.driver.getCapabilities.mockReturnValue([...descriptors, ...descriptors]);
    expect(() => manager.register(first.driver)).toThrow("duplicate capability");
    expect(manager.getDriver("first")).toBeUndefined();
    expect(manager.capabilities.list()).toEqual([]);
    first.driver.getCapabilities.mockReturnValue(descriptors);
    manager.register(first.driver);
    expect(() => manager.register(synthetic("first", "social").driver)).toThrow("Duplicate driver");
    expect(manager.capabilities.list().map(c => c.id)).toEqual(["account"]);
  });

  it.each([false, true])("isolates an invalid capability snapshot while provider stopped=%s and recovers on a valid snapshot", async stopped => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const healthy = synthetic("healthy", "messaging"), faulty = synthetic("faulty", "social");
    manager.register(healthy.driver); manager.register(faulty.driver);
    await Promise.all([manager.startDriver("healthy"), manager.startDriver("faulty")]);
    const original = faulty.driver.getCapabilities.getMockImplementation()!;
    const descriptors = faulty.driver.getCapabilities();
    expect(manager.capabilities.list("social")[0]).toMatchObject({ available: true, authorized: true });
    if (stopped) await manager.stopDriver("faulty");
    faulty.driver.getCapabilities.mockReturnValue([...descriptors, ...descriptors]);
    expect(await router.invoke(call("messaging"))).toMatchObject({ ok: true, value: { driver: "healthy" } });
    expect(await router.invoke(call("messaging", "healthy"))).toMatchObject({ ok: true });
    expect(manager.capabilities.list("social")).toMatchObject([{ driverId: "faulty", supported: true, available: false, authorized: false, snapshotError: true }]);
    expect(await router.invoke(call("social"))).toEqual(error("driver-error"));
    expect(await router.invoke(call("social", "faulty"))).toEqual(error("driver-error"));
    expect(faulty.driver.invoke).not.toHaveBeenCalled();
    faulty.driver.getCapabilities.mockImplementation(original);
    faulty.authorize(false);
    if (stopped) await manager.startDriver("faulty");
    expect(await router.invoke(call("social"))).toEqual(error("unauthorized"));
    faulty.authorize(true);
    expect(await router.invoke(call("social"))).toMatchObject({ ok: true, value: { driver: "faulty" } });
  });

  it("keeps the last valid capability ownership on snapshot exceptions so conflicts cannot silently fail over", async () => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const healthy = synthetic("healthy", "account"), faulty = synthetic("faulty", "account");
    manager.register(healthy.driver); manager.register(faulty.driver);
    await Promise.all([manager.startDriver("healthy"), manager.startDriver("faulty")]);
    const descriptors = faulty.driver.getCapabilities();
    faulty.driver.getCapabilities.mockReturnValue(descriptors);
    expect(manager.capabilities.list("account")).toHaveLength(2);
    // Mutating a driver-owned descriptor after a valid read must not corrupt the retained ownership.
    descriptors[0] = { ...descriptors[0], id: "unvalidated" };
    faulty.driver.getCapabilities.mockImplementation(() => { throw new Error("snapshot failed"); });
    expect(await router.invoke(call("account"))).toEqual(error("conflict"));
    expect(await router.invoke(call("account", "faulty"))).toEqual(error("driver-error"));
    expect(await router.invoke(call("account", "healthy"))).toMatchObject({ ok: true });
    expect(healthy.driver.invoke).toHaveBeenCalledOnce(); expect(faulty.driver.invoke).not.toHaveBeenCalled();
    await manager.disposeDriver("faulty");
    expect(await router.invoke(call("account"))).toMatchObject({ ok: true, value: { driver: "healthy" } });
  });
  it("does not assume a failed snapshot still reports an operation as unsupported", async () => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const healthy = synthetic("healthy", "account"), faulty = synthetic("faulty", "account");
    faulty.support(false);
    manager.register(healthy.driver); manager.register(faulty.driver);
    await Promise.all([manager.startDriver("healthy"), manager.startDriver("faulty")]);
    expect(await router.invoke(call("account"))).toMatchObject({ ok: true, value: { driver: "healthy" } });
    const original = faulty.driver.getCapabilities.getMockImplementation()!;
    faulty.driver.getCapabilities.mockImplementation(() => { throw new Error("snapshot failed"); });
    expect(await router.invoke(call("account"))).toEqual(error("conflict"));
    expect(await router.invoke(call("account", "faulty"))).toEqual(error("driver-error"));
    expect(healthy.driver.invoke).toHaveBeenCalledOnce();
    faulty.driver.getCapabilities.mockImplementation(original);
    expect(await router.invoke(call("account"))).toMatchObject({ ok: true, value: { driver: "healthy" } });
  });
  it("preserves prototype descriptors, conflict ownership and the validator receiver", async () => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const first = synthetic("first", "account"), second = synthetic("second", "account");
    class ReadOperation {
      #expected = input;
      get name() { return "read"; }
      validateInput(value: unknown) { return value === this.#expected; }
    }
    class AccountCapability implements CapabilityDescriptor {
      get id() { return "account"; }
      get driverId() { return "first"; }
      get version() { return 1; }
      get supported() { return true; }
      get available() { return true; }
      get authorized() { return true; }
      get operations() { return [new ReadOperation()]; }
    }
    first.driver.getCapabilities.mockImplementation(() => [new AccountCapability()]);
    manager.register(first.driver); manager.register(second.driver);
    await Promise.all([manager.startDriver("first"), manager.startDriver("second")]);
    expect(await router.invoke(call("account"))).toEqual(error("conflict"));
    expect(await router.invoke(call("account", "first"))).toMatchObject({ ok: true, value: { driver: "first" } });
    expect(await router.invoke({ ...call("account", "first"), input: {} })).toEqual(error("invalid-input"));
    expect(first.driver.invoke).toHaveBeenCalledOnce(); expect(second.driver.invoke).not.toHaveBeenCalled();
    first.driver.getCapabilities.mockImplementation(() => { throw new Error("snapshot failed"); });
    expect(await router.invoke(call("account"))).toEqual(error("conflict"));
    expect(await router.invoke(call("account", "first"))).toEqual(error("driver-error"));
  });

  it("validates the exact captured fields and retains prior ownership when a later descriptor is malformed", async () => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const first = synthetic("first", "account"), second = synthetic("second", "account");
    const original = first.driver.getCapabilities()[0];
    first.driver.getCapabilities.mockImplementation(() => {
      let reads = 0;
      return [{ ...original, get id() { return ++reads === 1 ? "account" : "changed"; } }];
    });
    manager.register(first.driver); manager.register(second.driver);
    await Promise.all([manager.startDriver("first"), manager.startDriver("second")]);
    expect(await router.invoke(call("account"))).toEqual(error("conflict"));
    expect(await router.invoke(call("account", "first"))).toMatchObject({ ok: true });
    const sparseOperations = new Array<CapabilityDescriptor["operations"][number]>(1);
    first.driver.getCapabilities.mockReturnValue([{ ...original, operations: sparseOperations }]);
    expect(await router.invoke(call("account"))).toEqual(error("conflict"));
    expect(await router.invoke(call("account", "first"))).toEqual(error("driver-error"));
    expect(first.driver.invoke).toHaveBeenCalledOnce(); expect(second.driver.invoke).not.toHaveBeenCalled();
  });
  it.each([new Error("validator failed"), new UnsupportedDriverOperationError()])("returns driver-error rather than rejecting for a throwing validator: %s", async failure => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const first = synthetic("first", "account");
    const descriptor = first.driver.getCapabilities()[0];
    const validateInput = vi.fn(() => { throw failure; });
    first.driver.getCapabilities.mockReturnValue([{ ...descriptor, operations: [{ name: "read", validateInput }] }]);
    manager.register(first.driver);
    await manager.startDriver("first");
    expect(await router.invoke(call("account"))).toEqual(error("driver-error"));
    expect(validateInput).toHaveBeenCalledWith(input);
    expect(first.driver.invoke).not.toHaveBeenCalled();
  });
  it("rejects unsupported capability/operation, unauthorized and unavailable separately, without calling the driver", async () => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const first = synthetic("first", "account"); manager.register(first.driver);
    expect(await router.invoke(call("social"))).toEqual(error("unsupported"));
    expect(await router.invoke({ ...call("account"), operation: "write" })).toEqual(error("unsupported"));
    expect(await router.invoke(call("account", "unknown"))).toEqual(error("unsupported"));
    expect(await router.invoke(call("account"))).toEqual(error("unavailable"));
    await manager.startDriver("first");
    first.support(false);
    expect(await router.invoke(call("account"))).toEqual(error("unsupported"));
    first.support(true); first.authorize(false);
    expect(manager.capabilities.list("account")[0]).toMatchObject({ supported: true, available: true, authorized: false });
    expect(await router.invoke(call("account"))).toEqual(error("unauthorized"));
    first.authorize(true); first.setAvailable(false);
    expect(await router.invoke(call("account"))).toEqual(error("unavailable"));
    first.setAvailable(true);
    expect(await router.invoke({ ...call("account"), input: { query: 1 } })).toEqual(error("invalid-input"));
    expect(first.driver.invoke).not.toHaveBeenCalled();
    expect(await router.invoke(call("account"))).toMatchObject({ ok: true });
  });

  it("reports a driver rejection without routing to another provider", async () => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const first = synthetic("first", "account"), second = synthetic("second", "account");
    manager.register(first.driver); manager.register(second.driver);
    await Promise.all([manager.startDriver("first"), manager.startDriver("second")]);
    first.driver.invoke.mockImplementationOnce(() => { throw new UnsupportedDriverOperationError(); });
    expect(await router.invoke(call("account", "first"))).toEqual(error("unsupported"));
    first.driver.invoke.mockImplementationOnce(() => { throw new Error("backend failed"); });
    expect(await router.invoke(call("account", "first"))).toEqual(error("driver-error"));
    expect(second.driver.invoke).not.toHaveBeenCalled();
  });

  it("reflects disconnect, reconnect and stop independently, including failed cleanup with a stale ready status", async () => {
    const manager = new DriverManager(), router = new OperationRouter(manager);
    const first = synthetic("first", "messaging"), second = synthetic("second", "social");
    manager.register(first.driver); manager.register(second.driver);
    await Promise.all([manager.startDriver("first"), manager.startDriver("second")]);
    first.connect(false);
    expect(manager.capabilities.list("messaging")[0]).toMatchObject({ supported: true, available: false, authorized: true });
    expect(await router.invoke(call("messaging"))).toEqual(error("unavailable"));
    expect(await router.invoke(call("social"))).toMatchObject({ ok: true });
    first.connect(true);
    expect(await router.invoke(call("messaging"))).toMatchObject({ ok: true });
    first.driver.stop.mockRejectedValueOnce(new Error("cleanup failed"));
    const stopping = manager.stopDriver("first");
    expect(await router.invoke(call("messaging"))).toEqual(error("unavailable"));
    await expect(stopping).rejects.toThrow("cleanup failed");
    expect(first.driver.getStatus().available).toBe(true);
    expect(await router.invoke(call("messaging"))).toEqual(error("unavailable"));
    expect(await router.invoke(call("social"))).toMatchObject({ ok: true });
    await manager.stopDriver("first");
    first.connect(true); // Even a stale ready status cannot reopen a stopped driver.
    expect(await router.invoke(call("messaging"))).toEqual(error("unavailable"));
    await manager.startDriver("first");
    expect(await router.invoke(call("messaging"))).toMatchObject({ ok: true });
    expect(second.driver.start).toHaveBeenCalledOnce();
    expect(second.driver.stop).not.toHaveBeenCalled();
  });
});
