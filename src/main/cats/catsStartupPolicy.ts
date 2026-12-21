/**
 * Startup policy for the Cats sidecar (P0 headless / background mode).
 *
 * The desktop launch warms the Cats sidecar from createWindow() via
 * scheduleCatsPrewarm(). A `--native-science-background` launch never calls
 * createWindow(), so without this policy nothing would start the sidecar, the
 * automation runner or the Feishu WS sync until the user opens a window.
 */
export interface CatsHeadlessStartupInput {
  /** Process was launched with `--native-science-background` (no window requested). */
  background: boolean
  /** Remote-access service is enabled for this profile and needs the Cats service without a window. */
  remoteServiceEnabled?: boolean
}

/**
 * Pure decision: should whenReady() warm the Cats sidecar without waiting for
 * a desktop window?
 *
 * - `background` launch: always yes. No window will be created, so this is the
 *   only chance to reach the existing onReady hooks (automation runner + Feishu WS).
 * - Normal launch: createWindow() already calls scheduleCatsPrewarm(); the
 *   headless path is only needed when the remote service must run as a service.
 *
 * scheduleCatsPrewarm() keeps its own once-guard (`catsPrewarmScheduled`), so a
 * later window open never starts a second sidecar.
 */
export function shouldStartCatsHeadlessly({
  background,
  remoteServiceEnabled = false,
}: CatsHeadlessStartupInput): boolean {
  return background === true || remoteServiceEnabled === true
}