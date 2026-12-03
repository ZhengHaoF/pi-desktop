import type { RpcServer } from "../contract/rpc";
import { resolveSessionPath } from "./session-reader";
import { sessionIndex } from "./session-index";
import { projectSessionProjection } from "./projects";

export async function emitIndexedSessionChange(
  server: Pick<RpcServer, "emit">,
  sessionId: string,
  cwd: string | null,
): Promise<void> {
  try {
    const filePath = await resolveSessionPath(sessionId);
    const session = filePath ? await sessionIndex.refreshPath(filePath) : null;
    if (session) {
      // Keep incremental events carrying the same project identity as
      // sessions.list; a session without it leaves its sidebar project group.
      server.emit("sessions.changed", session.id, {
        cwd: session.cwd,
        sessionId: session.id,
        session: { ...session, ...(await projectSessionProjection(session.id)) },
      });
      return;
    }
  } catch (error) {
    console.error("[agent-host] failed to refresh changed session:", error);
  }
  server.emit("sessions.changed", "*", { cwd, fullRefresh: true });
}
