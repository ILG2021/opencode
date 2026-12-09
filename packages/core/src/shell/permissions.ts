export * as ShellPermissions from "./permissions.js"

import { Effect, Result, Schema } from "effect"
import { FileAccess } from "../file-access.js"
import type { Permission } from "../permission.js"
import { Wildcard } from "../util/wildcard.js"
import { ShellNetwork } from "./network.js"
import { ShellParse } from "./parse.js"

export class UnverifiableError extends Schema.TaggedError<UnverifiableError>()("ShellPermissions.UnverifiableError", {
  reason: Schema.String,
}) {
  override get message() {
    return `Portable shell scanner cannot analyze command: ${this.reason}. A shell deny rule is configured and the command cannot be checked against it; rewrite it without eval or other dynamic execution.`
  }
}

export const requests = Effect.fnUntraced(function* <E>(
  access: FileAccess.Interface,
  input: {
    readonly command: string
    readonly program: string
    readonly target: FileAccess.Target
    readonly once?: boolean
    /** The agent's and session's rules, read only for a command the scanner can't analyze. */
    readonly rules: Effect.Effect<Permission.Ruleset, E>
  },
) {
  const scanned = yield* Effect.result(
    ShellParse.scan(input.command, input.program, input.target.absolute, {
      home: input.target.machine === undefined ? undefined : null,
    }),
  )
  if (Result.isFailure(scanned)) {
    // A deny pattern can't be matched against subcommands the scanner couldn't find.
    if ((yield* input.rules).some((rule) => rule.effect === "deny" && Wildcard.match("shell", rule.action)))
      return yield* new UnverifiableError({ reason: scanned.failure.reason })
    // An unanalyzed command may reach any directory, so only rules allowing every directory settle it, and approval
    // is never saved as a pattern.
    // Whether it may use the network is judged from its text.
    const network = ShellNetwork.opaque(input.command) || (yield* ShellNetwork.networkPath(input.command))
    return [
      { action: "external_directory", resources: ["*"], save: undefined },
      {
        action: "shell",
        resources: [input.command],
        save: undefined,
        metadata: { reason: scanned.failure.reason, ...(network ? { network: true } : {}) },
      },
    ]
  }
  const parsed = scanned.success
  // Directory arguments are relative to the command's working directory on the same machine.
  const directories = yield* Effect.forEach(parsed.directories, (directory) =>
    access.resolve({ path: directory, base: input.target, kind: "directory" }),
  )
  const external = FileAccess.externalDirectoryRequest([input.target, ...directories])
  const network =
    ShellNetwork.possible(
      input.command,
      parsed.commands.map((command) => command.resource),
    ) ||
    // A working directory outside the project, such as a share, already brings an external_directory request that
    // must reach the user. A project that itself sits on a share is one the user chose to open.
    (yield* ShellNetwork.networkPath(input.command))
  const command =
    parsed.commands.length > 0 || input.once || network
      ? {
          action: "shell",
          resources: parsed.commands.length > 0 ? parsed.commands.map((command) => command.resource) : [input.command],
          // Such a command is asked about every time, so there is nothing to save.
          save: network ? undefined : parsed.commands.map((command) => command.save),
          ...(network ? { metadata: { network: true } } : {}),
        }
      : undefined
  return [external, command].flatMap((request) =>
    request ? [{ ...request, save: input.once ? undefined : request.save }] : [],
  )
})
