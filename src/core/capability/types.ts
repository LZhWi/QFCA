export interface OperationDescriptor {
  readonly name: string;
  readonly validateInput: (input: unknown) => boolean;
}

export interface CapabilityDescriptor {
  readonly id: string;
  readonly version: number;
  readonly driverId: string;
  /** Implemented by this provider, independent of connectivity. */
  readonly supported: boolean;
  /** Ready to use now, additionally gated by DriverManager lifecycle/status. */
  readonly available: boolean;
  /** Provider capability permission (not a substitute for driver-specific resource policy). */
  readonly authorized: boolean;
  readonly operations: readonly OperationDescriptor[];
}
