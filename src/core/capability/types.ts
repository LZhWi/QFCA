export interface OperationDescriptor {
  readonly name: string;
  readonly validateInput: (input: unknown) => boolean;
}

export interface CapabilityDescriptor {
  readonly id: string;
  /** Change the version whenever an operation input contract changes. */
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
