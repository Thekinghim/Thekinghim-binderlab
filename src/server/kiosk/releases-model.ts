/**
 * Appversioner (OTA): typer och texter för webben (ren kod, inga hemligheter). Tjänsten:
 * ./releases.ts.
 */

export type RolloutStatus =
  "approved" | "downloaded" | "installing" | "installed" | "rolled_back" | "failed" | "cancelled";

export interface ReleaseView {
  readonly id: string;
  readonly versionCode: number;
  readonly versionName: string;
  readonly signerSha256: string;
  readonly signerChangeConfirmed: boolean;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly notes: string | null;
  readonly createdAt: string;
  readonly pausedAt: string | null;
  readonly pausedReason: string | null;
}

export interface RolloutView {
  readonly id: string;
  readonly releaseId: string;
  readonly versionName: string;
  readonly versionCode: number;
  readonly status: RolloutStatus;
  readonly approvedAt: string;
  readonly updatedAt: string | null;
  readonly reason: string | null;
  readonly detail: string | null;
}

/** Text för ett bytes läge (Appversioner och Styrning). */
export function rolloutStatusText(r: Pick<RolloutView, "status" | "versionName">): string {
  switch (r.status) {
    case "approved":
      return `Godkänd: ${r.versionName}. Väntar på att automaten hämtar den`;
    case "downloaded":
      return `Hämtad: ${r.versionName}. Väntar på nattfönstret (03–05)`;
    case "installing":
      return `Installerar ${r.versionName}`;
    case "installed":
      return `Installerad: ${r.versionName}`;
    case "rolled_back":
      return `Återställd till förra versionen`;
    case "failed":
      return `Misslyckades: ${r.versionName}`;
    case "cancelled":
      return `Avbruten: ${r.versionName}`;
  }
}

export const OTA_REASON_TEXT: Record<string, string> = {
  download_failed: "hämtningen misslyckades",
  size_mismatch: "filen hade fel storlek",
  sha256_mismatch: "filen var inte samma som den uppladdade",
  package_mismatch: "fel app",
  signer_mismatch: "fel signerare",
  version_not_newer: "versionen var inte nyare",
  storage_full: "minnet är fullt",
  install_failed: "installationen misslyckades",
  health_timeout: "den nya versionen startade inte",
  crash_loop: "den nya versionen kraschade",
};
