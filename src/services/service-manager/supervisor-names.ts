/**
 * The OS service-manager names a fleet-sprint supervisor can be registered
 * under -- ONE place for them, because three modules must agree on every name:
 *   - supervisor-service.ts registers and de-registers per-project instances;
 *   - supervisor-service-cleanup.ts (uninstall) finds and removes them;
 *   - member-fleet-install.ts (replace-full) stops and restarts them.
 * A name one of them does not know is a supervisor that survives uninstall or
 * is not restarted after a member replacement.
 *
 * Two generations of names:
 *   - legacy fixed names (one supervisor per machine): a v0.5 install
 *     descriptor or the fleet-supervisor SKILL.md recipe;
 *   - per-project instance names: a short stable id derived from the
 *     project's beads directory (supervisor-service.ts instanceIdFor), so
 *     several projects each get their own registration.
 * None of them collides with the fleet server's own names (MACOS_PLIST_LABEL,
 * LINUX_UNIT_NAME, WINDOWS_TASK_NAME in types.ts).
 */

/** Legacy fixed names. */
export const SUPERVISOR_LINUX_UNIT_NAMES = ['fleet-supervisor.service', 'apra-fleet-supervisor.service'] as const;
export const SUPERVISOR_MACOS_LABEL = 'com.apra-fleet.supervisor';
export const SUPERVISOR_WINDOWS_TASK_NAME = 'ApraFleetSupervisor';
export const SUPERVISOR_WINDOWS_WRAPPER_FILE = 'apra-fleet-supervisor-service.bat';

/** Length (hex chars) of a per-project instance id. */
export const SUPERVISOR_INSTANCE_ID_LENGTH = 12;
const ID = `[0-9a-f]{${SUPERVISOR_INSTANCE_ID_LENGTH}}`;

/** True for a well-formed per-project instance id. */
export function isSupervisorInstanceId(id: string): boolean {
  return new RegExp(`^${ID}$`).test(id);
}

/** Per-project names for instance `id`. */
export function supervisorInstanceNames(id: string): {
  /** launchd label (plist file is `<label>.plist`). */
  macosLabel: string;
  /** systemd --user unit file name. */
  linuxUnit: string;
  /** Windows scheduled task name (root folder). */
  windowsTask: string;
  /** Windows wrapper (.bat) file name in BIN_DIR; its hidden launcher is the same name with .js. */
  windowsWrapperFile: string;
} {
  if (!isSupervisorInstanceId(id)) throw new Error(`not a supervisor instance id: ${JSON.stringify(id)}`);
  return {
    macosLabel: `${SUPERVISOR_MACOS_LABEL}.${id}`,
    linuxUnit: `apra-fleet-supervisor-${id}.service`,
    windowsTask: `${SUPERVISOR_WINDOWS_TASK_NAME}-${id}`,
    windowsWrapperFile: `apra-fleet-supervisor-${id}.bat`,
  };
}

/** Matches a per-project plist file name; group 1 is the id. */
export const SUPERVISOR_MACOS_INSTANCE_PLIST_RE = new RegExp(`^com\\.apra-fleet\\.supervisor\\.(${ID})\\.plist$`);
/** Matches a per-project unit file name; group 1 is the id. */
export const SUPERVISOR_LINUX_INSTANCE_UNIT_RE = new RegExp(`^apra-fleet-supervisor-(${ID})\\.service$`);
/** Matches a per-project wrapper/launcher file name; group 1 is the id. */
export const SUPERVISOR_WINDOWS_INSTANCE_WRAPPER_RE = new RegExp(`^apra-fleet-supervisor-(${ID})\\.(bat|js)$`, 'i');
/** Matches a per-project scheduled task name; group 1 is the id. */
export const SUPERVISOR_WINDOWS_INSTANCE_TASK_RE = new RegExp(`^ApraFleetSupervisor-(${ID})$`);

/**
 * Port marker every per-project definition carries (systemd unit comment line,
 * Windows task Description), so member replace-full can find the
 * registration that serves the port it found a supervisor on without knowing
 * the project directory. The recorded list refuses two registrations on one
 * port, so the marker names at most one instance.
 */
export function supervisorPortMarker(port: number | string): string {
  return `apra-fleet-supervisor-port=${port}`;
}

/**
 * Every name member replace-full may put into a restart command. A name read
 * back from member output is used only when it passes this check, so member
 * output can never inject text into the next command.
 */
export function isKnownSupervisorServiceName(name: string): boolean {
  return name === SUPERVISOR_WINDOWS_TASK_NAME
    || name === 'fleet-supervisor'
    || SUPERVISOR_WINDOWS_INSTANCE_TASK_RE.test(name)
    || new RegExp(`^apra-fleet-supervisor-${ID}$`).test(name);
}
