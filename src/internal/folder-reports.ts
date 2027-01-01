import { Option } from "effect";
import { describeActivity, isQuiet, type Report } from "./file-sync";
import type { ServiceBackoff } from "./service-backoff";
import type { DaemonMessage } from "./wire";

type Status = Extract<DaemonMessage, { type: "status" }>;
export type FolderReport = Omit<Status, "type">;

export function completedSync({ folder, result }: { readonly folder: string; readonly result: Report }): FolderReport {
  const activity = isQuiet(result) ? "" : describeActivity(result);
  const change = activity === "" ? {} : { activity };
  return result.rejected.length > 0
    ? { folder, state: "attention", recovery: "manual", detail: result.rejected.join("; "), ...change }
    : { folder, state: "idle", ...change };
}

export const serviceWait = {
  state: "attention",
  recovery: "automatic",
  detail: "Not syncing. The Skill Sync service is temporarily unavailable. Syncing resumes automatically when it responds.",
} as const;

/** A reconnect must replay the latest status even if it changed offline. Replaying activity would date a past edit as new. */
export class FolderReports {
  private readonly latest = new Map<string, Status>();

  /** A poll can start the shared wait before a cycle reaches any folder. Keep actionable failures visible. */
  serviceWaitMs(input: {
    readonly backoff: ServiceBackoff;
    readonly folders: Iterable<string>;
    readonly send: (status: Status) => void;
  }): number {
    const waitMs = input.backoff.waitMs();
    if (waitMs === 0) return 0;
    for (const folder of input.folders) {
      if (this.latest.get(folder)?.recovery === "manual") continue;
      const maybeStatus = this.changed({ folder, ...serviceWait });
      if (Option.isSome(maybeStatus)) input.send(maybeStatus.value);
    }
    return waitMs;
  }

  current(folder: string): Status {
    const previous = Option.fromUndefinedOr(this.latest.get(folder));
    if (Option.isSome(previous)) return previous.value;
    const idle: Status = { type: "status", folder, state: "idle" };
    this.latest.set(folder, idle);
    return idle;
  }

  changed({ activity, ...report }: FolderReport): Option.Option<Status> {
    const previous = Option.fromUndefinedOr(this.latest.get(report.folder));
    if (activity === undefined && Option.exists(previous, (last) =>
      last.state === report.state && last.detail === report.detail && last.recovery === report.recovery)) return Option.none();
    const status: Status = { type: "status", ...report };
    this.latest.set(report.folder, status);
    return Option.some(activity === undefined ? status : { ...status, activity });
  }

  stopped(folder: string): void {
    this.latest.delete(folder);
  }
}
