/**
 * External-agent MCP capabilities text (Stage 1+2): the usage guide returned
 * by the `pi_capabilities` tool so a same-machine agent (Google Antigravity /
 * Gemini CLI) knows how to drive Pi Desktop. Extended in Stage 3 when the
 * core tools (`pi_*`) land.
 */
import type { ExternalAgentTool } from "./mcp-server.ts";
import type { CoreExternalAgentToolDeps } from "./tools/index.ts";
import { createCoreExternalAgentTools } from "./tools/index.ts";

export const PI_CAPABILITIES_TEXT = `# Pi Desktop external-agent MCP — usage guide

You are connected to Pi Agent Desktop on this machine through a loopback MCP server.
You can fully drive Pi Desktop: create/read/control agent sessions, delegate tasks,
read files and run work in the user's projects. Application-management surfaces
(credentials, channel login, pairing, settings, model configuration) are NOT
exposed and are denied by policy.

## How to delegate

1. Call \`pi_capabilities\` (this tool) first if you are unsure what is available.
2. Discover the long tail of Host RPC methods with \`pi_tools(query)\` and invoke
   them with \`pi_call(name, args)\`. Only allowlisted work-surface methods pass.
3. Prefer the direct core tools when present (session create/read/control,
   task start/wait), and use \`pi_call\` for everything else.

## Sessions and delegation (Stage 3b)

- pi_session_create (mode worker by default: full tool set minus goal_report, ai_feedback, delegate_task; ask_question stays; mode raw = desktop defaults; provider+modelId pins that model and bypasses Auto routing) creates a normal sidebar-visible desktop session through this plane.
- pi_delegate_start({title?, task, cwd?, projectId?, provider?, modelId?, profile?, constraints?, acceptanceCriteria?}) starts a delegated worker task and returns {taskId, status} immediately. At most 4 delegate tasks run concurrently (EXTERNAL_AGENT_MAX_CONCURRENT_TASKS); extra tasks queue FIFO (status queued) and start automatically as slots free.
- pi_delegate_wait / pi_wait poll (default timeout 120s, max 600s, MCP progress per poll) until settled, a pending ask_question appears (status needs_input + pending), or timeout. Settled results carry the <handoff> fields (status done/needs_input/failed, summary, evidence, changedFiles, verification, question?) plus sessionId/taskId pointers.
- pi_delegate_resume: {answer} continues a needs_input task and resolves a waiting_user task's pending ask (string = free text, or [{question,selected,other?}]); {instructions, rework:true} is a rework round (tracked via rounds with no hard cap); plain {instructions} after an interrupted task resumes it without counting a round.
- pi_delegate_abort marks a task interrupted; pi_delegate_list lists tracked tasks.
- Dialog auto-approval: in sessions created through this plane, extension dialogs other than ask (confirm, select, input, editor) are auto-approved and audited (confirm=yes, select=first option, input/editor=prefill text). ask is never auto-approved; sessions created outside this plane are never auto-approved.

## Handoff contract

- Long-running work returns a \`taskId\` immediately (\`*_start\` pattern). Poll
  with \`pi_wait(taskId)\` (or the MCP progress stream) instead of keeping a call
  open indefinitely. At most 4 delegated tasks run concurrently by default.
- Results are capped to a ~10 KiB text summary plus a pointer (sessionId /
  taskId). Use the pointer to read full detail through session/file reads;
  never expect a whole transcript inline.
- A delegated session is a normal Pi Desktop session: the user can see it,
  switch to it, and take over at any time. Name tasks clearly in prompts.

## needs_input / pending requests (ask degradation)

- If a delegated worker asks a question via \`ask_question\`, the request also
  appears in Pi Desktop (and on the phone via the remote approval bridge).
- First answer wins: answering in Gemini, in the desktop UI, or on the phone
  resolves the same pending request.
- If nobody answers within 5 minutes, the worker continues autonomously with
  \`answered: null\` and applies its own fallback rules.
- Look for \`needs_input\` / pending-request fields in wait results before
  assuming a task is blocked forever.

## Events

- There is no push subscription: poll session state / wait on tasks, or use
  MCP progress notifications (\`notifications/progress\`) during a call.

## Direct tools

- 'pi_tools({query?, limit?})' discover allowlisted Host RPC methods; 'pi_call({name, args})' invoke one.
- 'pi_sessions_list({projectId?, cwd?, limit?, detail?})', 'pi_session_get({sessionId, includeState?})',
  'pi_session_rename({sessionId, name})', 'pi_session_delete({sessionId, force?})'.
- 'pi_agent_state({sessionId})', 'pi_agent_prompt({sessionId, message, behavior?: 'prompt'|'steer'|'follow_up'})',
  'pi_agent_abort({sessionId})'.
- 'pi_files_list({path})', 'pi_files_read({path, offset?, limit?})' (offset/limit slice lines).
- 'pi_projects_list({query?, limit?, detail?})', 'pi_project_create({name, roots:[{id,path,label?,role?}], primaryRootId?, shared?, requestId?, createDirectory?})' or simplified 'pi_project_create({name, path, label?, role?, createDirectory?, shared?, requestId?})' (single root id "root"; createDirectory:true creates missing local directories first).
- 'pi_pending_requests({sessionId?})' list pending ask/confirm/select/input dialogs for sessions created through this plane;
  'pi_respond({requestId, sessionId?, response})' answer one (external-plane sessions only) — flat body:
  '{confirmed:boolean}' | '{answers:[{question,selected,other?}]}' | '{value:string}' | '{cancelled:true}'.
  First answer wins across caller/desktop/phone; pending requests expire per their dialog timeout.

## Limits

- Tool results are truncated to ~10 KiB with a \`…N chars truncated…\` marker and
  a pointer note. Page through session context instead of re-reading everything.
- Denied calls return an explicit error; do not retry management-plane methods.
`;

export function createPiCapabilitiesTool(): ExternalAgentTool {
  return {
    name: "pi_capabilities",
    description:
      "Usage guide for driving Pi Agent Desktop from an external agent: delegation, handoff, needs_input, limits.",
    inputSchema: { type: "object", properties: {}, additionalProperties: false },
    handler: () => ({ text: PI_CAPABILITIES_TEXT }),
  };
}

/**
 * Default tool set: `pi_capabilities` alone when no deps are wired (Stage
 * 1+2, tests), the full core `pi_*` set when the host provides an RPC port
 * and approvals channel (Stage 3a).
 */
export interface DefaultExternalAgentToolsResult {
  tools: ExternalAgentTool[];
  dispose: () => void;
}

export function createDefaultExternalAgentTools(deps?: CoreExternalAgentToolDeps): DefaultExternalAgentToolsResult {
  return deps ? createCoreExternalAgentTools(deps) : { tools: [createPiCapabilitiesTool()], dispose: () => {} };
}
