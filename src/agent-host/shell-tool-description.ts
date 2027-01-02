import { Type, type TSchema } from "typebox";

const DESCRIPTION_PROMPT =
  "Briefly describe the command's purpose in the user's language; do not repeat the command or claim success.";

/** Model-facing guidance appended to the Windows Bash tool (Git Bash / MSYS). */
export const GIT_BASH_GUIDELINES: readonly string[] = Object.freeze([
  "Git Bash (MSYS) rewrites any argument that looks like a POSIX absolute path before starting a native Windows program, so `/flag` options arrive as paths: cmd.exe gets `cmd /c` as `C:/` and starts in interactive mode. Write those flags with a double slash (`cmd //c`, `reg //v`) or prefix the command with `MSYS_NO_PATHCONV=1`.",
  "When a script containing `$` goes through wsl.exe, run it as `wsl.exe -d <distro> --exec bash -lc '…'` (short form `-e`, or write the script to a file and run `wsl.exe -e bash <path>`); do not use `wsl.exe -- …`, which reparses the arguments through the WSL login shell and expands `$var`/`$?` before your script runs.",
  "MSVC diagnostics follow the Windows display language, so `cl.exe` on a Chinese Windows prints GBK/CP936 text. Prefix compiler commands with `VSLANG=1033` (for example `VSLANG=1033 cl.exe /c file.c`) to keep compiler errors in English.",
]);

/** Model-facing guidance appended to the Windows PowerShell tool. */
export const WSL_SCRIPT_GUIDELINES: readonly string[] = Object.freeze([
  "When a task needs Linux-only tooling through WSL, write the script to a file and run it with `wsl.exe -e <interpreter> <path>`.",
  "Avoid nesting `bash -lc` with quoted inline code from PowerShell: Windows PowerShell 5.1 drops embedded double quotes when forwarding arguments to native executables.",
]);

/** Add an optional model-facing purpose summary without changing shell execution. */
export function withShellToolDescriptionParameter<T extends { parameters: TSchema }>(definition: T): T {
  if (!Type.IsObject(definition.parameters)) {
    throw new TypeError("Shell tool parameters must be an object schema");
  }

  return {
    ...definition,
    parameters: {
      ...definition.parameters,
      properties: {
        ...definition.parameters.properties,
        description: Type.Optional(Type.String({ description: DESCRIPTION_PROMPT })),
      },
    },
  } as T;
}

/** Append model-facing guidance without changing shell execution. */
export function withShellToolGuidance<T extends { promptGuidelines?: string[] }>(
  definition: T,
  guidelines: readonly string[],
): T {
  return {
    ...definition,
    promptGuidelines: [...new Set([...(definition.promptGuidelines ?? []), ...guidelines])],
  } as T;
}
