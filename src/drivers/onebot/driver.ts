import { validateResponsePayload, type QqBackendStatus } from "../../contract";
import { UnsupportedDriverOperationError, type Driver, type DriverOperation } from "../../core/driver/types";
import { QqOneBotSession, type QqSessionOptions } from "../../runtime/session";

export const ONEBOT_DRIVER_ID = "onebot";

type Session = Pick<QqOneBotSession, "start" | "stop" | "quiesce" | "send">
  & Partial<Pick<QqOneBotSession, "getStatus" | "mediaBeginUpload" | "mediaWrite" | "mediaRead" | "mediaRelease">>;
export type SessionFactory = (options: QqSessionOptions) => Session;

/** OneBot transport, connection epochs, queues and media remain owned by the session. */
export class OneBotDriver implements Driver {
  readonly id = ONEBOT_DRIVER_ID;
  private readonly session: Session;
  private status: QqBackendStatus = { phase: "waiting-backend" };
  private statusRevision = 0;

  constructor(options: QqSessionOptions, factory: SessionFactory = (value) => new QqOneBotSession(value)) {
    this.session = factory({ ...options, onStatus: (status) => {
      this.status = structuredClone(status);
      this.statusRevision++;
      options.onStatus?.(status);
    } });
  }

  async start(): Promise<QqBackendStatus> {
    const revision = this.statusRevision;
    const status = await this.session.start();
    // Cache only valid snapshots; the manager must see invalid results for rollback.
    // A newer status event may also arrive before the startup snapshot resolves.
    if (revision === this.statusRevision && validateResponsePayload("start", status)) this.status = structuredClone(status);
    return status;
  }

  getStatus(): QqBackendStatus { return this.session.getStatus?.() ?? structuredClone(this.status); }
  quiesce(): void { this.session.quiesce(); }
  async stop(): Promise<void> {
    await this.session.stop();
    this.status = { phase: "waiting-backend" };
  }

  invoke(operation: DriverOperation): unknown {
    switch (operation.method) {
      case "send": return this.session.send(operation.payload);
      case "mediaBeginUpload": if (this.session.mediaBeginUpload) return this.session.mediaBeginUpload(operation.payload); break;
      case "mediaWrite": if (this.session.mediaWrite) return this.session.mediaWrite(operation.payload); break;
      case "mediaRead": if (this.session.mediaRead) return this.session.mediaRead(operation.payload); break;
      case "mediaRelease": if (this.session.mediaRelease) return this.session.mediaRelease(operation.payload); break;
    }
    throw new UnsupportedDriverOperationError();
  }
}
