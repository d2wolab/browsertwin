/**
 * Optional default-deny of prompt-type permissions per profile — **off by
 * default**.
 *
 * It is not the default because `Browser.setPermission(denied)`
 * makes pages see `Notification.permission === 'denied'` and
 * `permissions.query(...).state === 'denied'`, where a person's untouched Chrome
 * says `'default'` / `'prompt'`. The daemon now leaves Chrome's defaults (ask)
 * alone; `SdkHostOptions.defaultDenyPermissions: true` enables this only for a
 * user who explicitly chose it.
 *
 * Names were checked on Chrome 157 (Windows):
 * all below are accepted; `hand-tracking` and `sensors` are rejected.
 *
 * @module
 */

/** One `Browser.setPermission` descriptor. */
export interface PermissionDescriptor {
  name: string;
  sysex?: boolean;
  panTiltZoom?: boolean;
}

/**
 * Prompt-type permissions, aligned with the SDK reason keys
 * (`notifications, location, camera, microphone, pan_tilt_zoom_microphone, midi,
 * clipboard, local_network_access, storage_access, window_management, local_fonts`).
 * Permissions that are granted without a prompt for normal users (clipboard-write,
 * background-sync, pointer-lock …) are deliberately left alone: denying them
 * would make the profile look different from a regular one.
 */
export const DEFAULT_DENIED_PERMISSIONS: readonly PermissionDescriptor[] = [
  { name: "notifications" },
  { name: "geolocation" },
  { name: "camera" },
  { name: "camera", panTiltZoom: true },
  { name: "microphone" },
  { name: "midi" },
  { name: "midi", sysex: true },
  { name: "clipboard-read" },
  { name: "local-network-access" },
  { name: "storage-access" },
  { name: "top-level-storage-access" },
  { name: "window-management" },
  { name: "local-fonts" },
  { name: "idle-detection" },
  { name: "display-capture" },
  { name: "speaker-selection" },
  { name: "captured-surface-control" },
];

/** Result of {@link applyDefaultDeny}. */
export interface DefaultDenyReport {
  denied: string[];
  failed: { name: string; message: string }[];
}

const label = (d: PermissionDescriptor) => d.name + (d.sysex ? "+sysex" : "") + (d.panTiltZoom ? "+ptz" : "");

/**
 * Sends `Browser.setPermission(denied)` for every descriptor (all origins).
 * Failures are collected, never thrown (an unknown name on another Chrome version
 * must not stop the daemon).
 *
 * @param browserCall Browser-level CDP call (`CdpMux.browserCall`).
 * @param browserContextId Optional context (default context when omitted).
 */
export async function applyDefaultDeny(
  browserCall: (method: string, params?: Record<string, unknown>) => Promise<unknown>,
  browserContextId?: string,
  list: readonly PermissionDescriptor[] = DEFAULT_DENIED_PERMISSIONS,
): Promise<DefaultDenyReport> {
  const report: DefaultDenyReport = { denied: [], failed: [] };
  await Promise.all(
    list.map(async (d) => {
      const params: Record<string, unknown> = { permission: { ...d }, setting: "denied" };
      if (browserContextId) params.browserContextId = browserContextId;
      try {
        await browserCall("Browser.setPermission", params);
        report.denied.push(label(d));
      } catch (error) {
        report.failed.push({ name: label(d), message: String((error as Error)?.message ?? error) });
      }
    }),
  );
  return report;
}
