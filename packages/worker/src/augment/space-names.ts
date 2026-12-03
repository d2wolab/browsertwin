/**
 * `taskSpace("<name>")` reopens a space by name only for the agent that made it.
 *
 * The SDK (unchanged) resolves a name against `listTaskSpaces()` and reopens any agent-owned space of that name, so two
 * agents that pick the same name ("read fund quotes" from an example) work in, and finish, each other's space. Here,
 * before the SDK resolves a string name:
 * - no space has that name, or it is the user's own (the SDK reports BTWIN_TASK_SPACE_NAME_IN_USE): unchanged;
 * - an `agent` space this agent made (daemon `spaceOwners`): reopened, as before;
 * - this agent's space that is with the user (`agentDelegatedToUser`): an error that says to leave it, as reopening it
 *   by name, or opening a second space for the same goal, would go around the hand-off;
 * - any other agent space (another agent or shell, or made before the daemon started): a new space `<name> (2)`, and
 *   one line on stderr says so and how to open the other one on purpose (by id).
 * Opening by id (`taskSpace(7)`) is not touched.
 *
 * @module
 */


/** A row of `btwinRuntime.listTaskSpaces()`. */
interface SpaceRow {
  id: number;
  name?: string;
  taskId?: string;
  ownership?: string;
}

type Owners = () => Promise<{ id: number; name: string }[] | undefined>;

let ownersSource: Owners | undefined;

/** Installs (or removes) the daemon query for the spaces this run's agent made. */
export function setSpaceOwnersSource(source: Owners | undefined): void {
  ownersSource = source;
}

/** Decision for one name (exported for tests). */
export type NameDecision = { kind: "pass" } | { kind: "rename"; name: string; other: SpaceRow } | { kind: "withUser"; space: SpaceRow };

/** Decides what `taskSpace(name)` should open. */
export function decideName(name: string, rows: SpaceRow[], mine: { id: number; name: string }[]): NameDecision {
  const match = rows.find((s) => s.name === name || s.taskId === name);
  if (!match || match.ownership === "user" || (match.ownership !== "agent" && match.ownership !== "agentDelegatedToUser")) return { kind: "pass" };
  const own = mine.some((m) => m.id === match.id);
  if (own && match.ownership === "agent") return { kind: "pass" };
  if (own) return { kind: "withUser", space: match };
  const taken = new Set(rows.flatMap((s) => [s.name, s.taskId]).filter((v): v is string => typeof v === "string"));
  let n = 2;
  while (taken.has(`${name} (${n})`)) n += 1;
  return { kind: "rename", name: `${name} (${n})`, other: match };
}

/** Error for this agent's own space that the user has. */
export function withUserError(space: SpaceRow): Error {
  return Object.assign(
    new Error(
      `task space ${JSON.stringify(space.name ?? space.taskId)} (id ${space.id}) is yours but the user has control of it. ` +
        `Leave it alone until the user says they are done, then continue with takeOverTaskSpace(${space.id}). ` +
        `For a different goal, use a different task space name.`,
    ),
    { error_code: "BTWIN_TASK_SPACE_USER_IN_CONTROL", spaceId: space.id },
  );
}

/**
 * Wraps a task-space helper (`taskSpace`, `useOrCreateTaskSpace`) so a string name follows the rules above.
 * @param original The SDK helper.
 * @param notice Writes the one-line notice (stderr in the worker).
 */
export function guardSpaceName<T>(original: (...args: unknown[]) => Promise<T>, notice: (line: string) => void): (...args: unknown[]) => Promise<T> {
  return async function (this: unknown, ...args: unknown[]): Promise<T> {
    const [name, ...rest] = args;
    const runtime = (globalThis as { btwinRuntime?: { listTaskSpaces?: () => Promise<{ taskSpaces?: SpaceRow[] }> } }).btwinRuntime;
    if (typeof name !== "string" || !ownersSource || typeof runtime?.listTaskSpaces !== "function") return original.apply(this, args);
    let rows: SpaceRow[];
    try {
      rows = (await runtime.listTaskSpaces())?.taskSpaces ?? [];
    } catch {
      return original.apply(this, args); // the SDK reports the failure itself
    }
    if (!rows.some((s) => s.name === name || s.taskId === name)) return original.apply(this, args);
    const mine = (await ownersSource().catch(() => undefined)) ?? [];
    const decision = decideName(name, rows, mine);
    if (decision.kind === "pass") return original.apply(this, args);
    if (decision.kind === "withUser") throw withUserError(decision.space);
    const task = await original.apply(this, [decision.name, ...rest]);
    const id = (task as { spaceId?: unknown } | undefined)?.spaceId;
    notice(
      `btwin: a task space named ${JSON.stringify(name)} (id ${decision.other.id}) belongs to another agent or shell, so this opened a new task space ${JSON.stringify(decision.name)}${typeof id === "number" ? ` (id ${id})` : ""}. ` +
        `Use its id from now on. To work in space ${decision.other.id} on purpose, open it by id: taskSpace(${decision.other.id}).`,
    );
    return task;
  };
}
