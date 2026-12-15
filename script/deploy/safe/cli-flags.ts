/**
 * Reads CLI flags straight from `argv`, refusing any form whose meaning is not
 * unambiguous. Import it in a citty command that reads a signing flag: citty
 * cannot distinguish `--ledgerLive=no` from a bare `--ledgerLive` and keeps only
 * the last occurrence of a repeated flag, and neither is recoverable once the
 * command body runs.
 */

import {
  defineCittyPlugin,
  runMain as cittyRunMain,
  type ArgsDef,
  type CittyPlugin,
  type CommandDef,
} from 'citty'

export interface IFlagName {
  /** The spelling registered with the parser, e.g. `ledgerLive`. */
  camel: string
  /** The dashed spelling an operator may type instead, e.g. `ledger-live`. */
  kebab: string
}

interface IOccurrence {
  /** The `=value`, or undefined for a bare flag. */
  assigned?: string
  /** The next argv entry, when it is not itself a flag. */
  following?: string
  /** True for the `--no-<flag>` spelling. */
  negated: boolean
}

const occurrences = (argv: string[], name: IFlagName): IOccurrence[] => {
  // Everything after a bare `--` is the callee's, not ours.
  const terminator = argv.indexOf('--')
  const scanned = terminator === -1 ? argv : argv.slice(0, terminator)

  const spellings = [name.camel, name.kebab]
  const prefixes = spellings.flatMap((s) => [`--${s}`, `--no-${s}`])

  const found: IOccurrence[] = []
  scanned.forEach((entry, index) => {
    // Matched whole, never by prefix: `--ledgerLiveExtra` is a different flag,
    // and a value that merely contains the flag name is not an occurrence.
    const match = prefixes.find(
      (prefix) => entry === prefix || entry.startsWith(`${prefix}=`)
    )
    if (!match) return

    const next = scanned[index + 1]
    found.push({
      negated: match.startsWith('--no-'),
      ...(entry.includes('=')
        ? { assigned: entry.slice(entry.indexOf('=') + 1) }
        : {}),
      ...(next !== undefined && !next.startsWith('-')
        ? { following: next }
        : {}),
    })
  })

  return found
}

const uniqueOccurrence = (
  argv: string[],
  name: IFlagName
): IOccurrence | undefined => {
  const found = occurrences(argv, name)
  if (found.length > 1)
    throw new Error(
      `--${name.camel} was given more than once (${found.length}×). Which one wins is not something this script should decide quietly — pass it once.`
    )

  return found[0]
}

const toKebab = (name: string): string =>
  name.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()

const toCamel = (name: string): string =>
  name.replace(/-([a-z0-9])/g, (_, char: string) => char.toUpperCase())

const BOOLEAN_LITERAL = /^(true|false|yes|no|on|off|0|1)$/i

const PLUGIN_NAME = 'refuse-ambiguous-flags'

/** Every argv token citty accepts as this argument, e.g. `--dry-run`, `-n`. */
const spellingsOf = (name: string, aliases: string[]): string[] => {
  const tokens = new Set<string>()
  for (const spelling of [name, ...aliases]) {
    if (spelling.length === 1) {
      // citty also accepts a one-letter alias in long form: `--n`.
      tokens.add(`-${spelling}`).add(`--${spelling}`).add(`--no-${spelling}`)
      continue
    }
    for (const form of [spelling, toCamel(spelling), toKebab(spelling)])
      tokens.add(`--${form}`).add(`--no-${form}`)
  }
  return [...tokens]
}

/**
 * Refuses any declared flag whose parse would silently differ from what the
 * operator meant:
 *
 * - given more than once, in any spelling or alias: citty keeps only the last,
 *   so `--dry-run --dryRun=false` reaches the body as a plain `false`;
 * - a value flag with no value before the next flag: `--ticket --dry-run`
 *   parses as `ticket: '--dry-run'` and drops the dry run; or with no value
 *   at all (`--networks` last, or `--networks=`), which parses as `''`;
 * - a boolean followed by a separate `true`/`false`-like token: `--apply false`
 *   parses as `apply: true` plus a stray positional;
 * - a boolean with an attached value other than `true`/`false`, or any value
 *   on a `--no-` form: `--apply=0` parses as `apply: true`.
 *
 * Messages never repeat the token after a flag: it can be a key or an RPC URL.
 *
 * {@link runMain} adds it to every command; pass it explicitly only to name
 * arguments that may repeat.
 *
 * @param repeatable - Arguments the command reads itself with
 * {@link readRepeatedValueFlag}, and so may legitimately repeat.
 * @returns A plugin for the command's `plugins`.
 * @throws From setup, before the command body runs, on any of the above.
 */
export const refuseAmbiguousFlags = (repeatable: string[] = []): CittyPlugin =>
  defineCittyPlugin({
    name: PLUGIN_NAME,
    setup: async ({ rawArgs, cmd }) => {
      const resolved = typeof cmd.args === 'function' ? cmd.args() : cmd.args
      const args: ArgsDef = (await resolved) ?? {}
      const terminator = rawArgs.indexOf('--')
      const scanned = terminator === -1 ? rawArgs : rawArgs.slice(0, terminator)
      const hasPositional = Object.values(args).some(
        (def) => def.type === 'positional'
      )

      for (const [name, def] of Object.entries(args)) {
        if (def.type === 'positional') continue
        const alias: string | string[] | undefined =
          'alias' in def ? def.alias : undefined
        const aliases =
          alias === undefined ? [] : Array.isArray(alias) ? alias : [alias]
        const tokens = spellingsOf(name, aliases)
        const hits = scanned.flatMap((entry, index) =>
          tokens.some(
            (token) => entry === token || entry.startsWith(`${token}=`)
          )
            ? [index]
            : []
        )

        if (hits.length > 1 && !repeatable.includes(name))
          throw new Error(
            `--${name} was given more than once (${hits.length}×). Which one wins is not something this script should decide quietly — pass it once.`
          )

        for (const index of hits) {
          const entry = scanned[index] as string
          const switches = `Pass --${name} to switch it on, or --no-${name} to switch it off.`

          // citty reads every boolean value except the exact string `false` as on.
          if (def.type === 'boolean' && entry.includes('=')) {
            const [flag, value] = [
              entry.slice(0, entry.indexOf('=')),
              entry.slice(entry.indexOf('=') + 1),
            ]
            if (flag.startsWith('--no-') || !/^(true|false)$/.test(value))
              throw new Error(
                `${flag} was given a value citty would not read the way it looks: it reads only an exact 'false' as off. ${switches}`
              )
          }

          // rawArgs, not scanned: citty takes a `--` straight after a value flag
          // as that flag's value and keeps parsing the flags behind it.
          const next = rawArgs[index + 1]
          // An empty value reaches the body as '', which several commands read
          // as "no restriction" and so widen the run.
          const equals = entry.indexOf('=')
          const flag = equals === -1 ? entry : entry.slice(0, equals)
          const operand = equals === -1 ? next : entry.slice(equals + 1)
          if (
            def.type !== 'boolean' &&
            !flag.startsWith('--no-') &&
            (operand === undefined || operand === '')
          )
            throw new Error(`${flag} needs a value. Pass ${flag} <value>.`)
          if (entry.includes('=') || next === undefined) continue

          if (def.type === 'boolean' && BOOLEAN_LITERAL.test(next))
            throw new Error(
              `${entry} takes no separate value; '${next}' would be ignored. ${switches}${
                hasPositional
                  ? ` If '${next}' is a positional argument, put it before ${entry}.`
                  : ''
              }`
            )

          if (
            def.type !== 'boolean' &&
            !entry.startsWith('--no-') &&
            next.startsWith('-') &&
            next !== '-' &&
            !/^-\d/.test(next)
          )
            throw new Error(
              `${entry} needs a value, but is followed by another flag, which citty would take as that value. Pass ${entry} <value>.`
            )
        }
      }
    },
  }) as CittyPlugin

const withAmbiguousFlagsRefused = async (
  cmd: CommandDef<ArgsDef>
): Promise<void> => {
  const plugins = cmd.plugins ?? []
  const resolvedPlugins = await Promise.all(
    plugins.map((plugin) =>
      Promise.resolve(typeof plugin === 'function' ? plugin() : plugin)
    )
  )
  if (!resolvedPlugins.some((plugin) => plugin?.name === PLUGIN_NAME))
    cmd.plugins = [...plugins, refuseAmbiguousFlags()]

  const subCommands = await (typeof cmd.subCommands === 'function'
    ? cmd.subCommands()
    : cmd.subCommands)
  if (!subCommands) return
  // Pin the resolved subcommands: a lazy loader citty calls again later could
  // hand back a fresh object without the plugin.
  const resolved: Record<string, CommandDef<ArgsDef>> = {}
  for (const [name, sub] of Object.entries(subCommands)) {
    const resolvedSub = (await (typeof sub === 'function'
      ? sub()
      : sub)) as CommandDef<ArgsDef>
    await withAmbiguousFlagsRefused(resolvedSub)
    resolved[name] = resolvedSub
  }
  cmd.subCommands = resolved
}

/**
 * citty's `runMain`, with {@link refuseAmbiguousFlags} on the command and every
 * subcommand that does not already carry it. Every CLI in this repo imports
 * `runMain` from here, not from citty.
 *
 * @param cmd - The root command.
 * @param opts - Passed through to citty's `runMain`.
 */
export const runMain = async <T extends ArgsDef = ArgsDef>(
  cmd: CommandDef<T>,
  opts: Parameters<typeof cittyRunMain>[1] = {}
): Promise<void> => {
  await withAmbiguousFlagsRefused(cmd as unknown as CommandDef<ArgsDef>)
  await cittyRunMain(cmd, opts)
}

export interface IBooleanFlagOptions {
  /** Some flags default ON, e.g. `--ledger` when signing. */
  whenAbsent?: boolean
}

/**
 * Reads a boolean citty argument that a command has already had parsed for it.
 *
 * Prefer {@link readBooleanFlag} where the command can reach `argv`. This is for
 * a command whose body only sees `args`, and it exists because a `type:
 * 'boolean'` argument does not always arrive as a boolean: `--flag=true` arrives
 * as `'true'` and `--flag=no` as `'no'`. Anything present that is not an
 * explicit `false` therefore counts as on: for a `--dry-run` the alternative is
 * broadcasting a run the operator asked to simulate.
 *
 * citty keeps only the last occurrence of a repeated flag, so this cannot see a
 * repeat. Pair it with {@link refuseAmbiguousFlags} on the command: which
 * occurrence wins decides the safe direction, and that differs per flag (on for
 * `--dry-run`, off for `--allowOverride`).
 *
 * Declare such an argument with no citty `default`; a flag that is on unless
 * switched off keeps its fallback here, via `whenAbsent`.
 *
 * Only for a flag where **on is the safe direction**. Resolving an unreadable
 * value to on is fail-safe for `--dry-run` and fail-dangerous for anything that
 * widens what the run touches: `--all-networks 0` would fan out to every
 * network, `--skip-confirmation 0` would skip the last prompt before a
 * production deploy. Read those with {@link readBooleanFlag}, which refuses a
 * value it cannot read instead of choosing.
 *
 * @param value - The argument as citty resolved it.
 * @param options - What absence means, when it is not `false`.
 * @returns Whether the flag is on.
 * @throws If the flag was passed more than once.
 */
export const flagIsOn = (
  value: unknown,
  options: IBooleanFlagOptions = {}
): boolean => {
  if (value === undefined) return options.whenAbsent ?? false

  if (Array.isArray(value))
    throw new Error(
      `A boolean flag was given more than once (parsed as ${JSON.stringify(
        value
      )}). Which occurrence wins is not something this script should decide quietly — pass it once.`
    )

  // Stated as what is off rather than what is on, because the set of shapes
  // citty can hand this is open. `''` cannot arise for a `type: 'boolean'`
  // argument; it is here for a value argument read through this function.
  return value !== false && value !== 'false' && value !== ''
}

/**
 * Reads a boolean flag, refusing any form that is not unambiguous.
 *
 * @param argv - Raw arguments, normally `process.argv`.
 * @param name - Both spellings of the flag.
 * @param options - What absence means, when it is not `false`.
 * @returns Whether the flag is on.
 * @throws If the flag appears more than once, or carries a value other than
 * `true` or `false`.
 */
export const readBooleanFlag = (
  argv: string[],
  name: IFlagName,
  options: IBooleanFlagOptions = {}
): boolean => {
  const occurrence = uniqueOccurrence(argv, name)
  if (!occurrence) return options.whenAbsent ?? false

  const value = occurrence.assigned ?? occurrence.following

  // `--no-flag=false` is a double negative with no obvious reading.
  if (occurrence.negated && value !== undefined)
    throw new Error(
      `--no-${name.camel} takes no value; got '${value}'. Pass --no-${name.camel} on its own, or --${name.camel}=${value}.`
    )

  if (value === undefined) return !occurrence.negated
  if (value === 'true') return !occurrence.negated
  if (value === 'false') return occurrence.negated

  throw new Error(
    `--${name.camel} accepts no value, 'true' or 'false'; got '${value}'. Pass --${name.camel} on its own to enable it.`
  )
}

/**
 * Reads an opt-out flag — one whose own name begins with `no`, such as
 * `--noPropose` — as whether the operator asked to opt out.
 *
 * Needed because citty reads a leading `--no-` as *negating* the
 * rest of the name rather than as part of it: `--no-propose` never reaches the
 * command as `noPropose` at all, it arrives as `{ propose: false }`. Declaring
 * the argument as `noPropose` therefore leaves its kebab spelling silently
 * inert, and the run does the very thing it was told to skip. Both spellings
 * are resolved here, from argv, and a `--propose=false` with them.
 *
 * @param argv - Raw arguments, normally `process.argv`.
 * @param positive - The flag being opted out of, e.g. `propose`.
 * @returns Whether the opt-out is on.
 * @throws If either spelling appears more than once, or carries a value other
 * than `true` or `false`.
 */
export const readOptOutFlag = (
  argv: string[],
  positive: IFlagName
): boolean => {
  // Spelled without a `-` after `no`, so citty leaves it alone and reads it as a
  // name rather than as a negation of `positive`.
  const negative = `no${positive.camel
    .charAt(0)
    .toUpperCase()}${positive.camel.slice(1)}`
  const negativeName = { camel: negative, kebab: negative }

  const given = (name: IFlagName, read: () => boolean): boolean | undefined =>
    uniqueOccurrence(argv, name) === undefined ? undefined : read()

  const fromNegative = given(negativeName, () =>
    readBooleanFlag(argv, negativeName)
  )
  const fromPositive = given(
    positive,
    () => !readBooleanFlag(argv, positive, { whenAbsent: true })
  )

  // The two spellings land on different parser keys, so a contradiction between
  // them slips past the per-flag duplicate check that refuses `--propose
  // --no-propose`. Refused here for the same reason that one is.
  if (
    fromNegative !== undefined &&
    fromPositive !== undefined &&
    fromNegative !== fromPositive
  )
    throw new Error(
      `--${negative} and --${positive.camel} were both given and disagree. Which one wins is not something this script should decide quietly — pass one.`
    )

  return fromNegative ?? fromPositive ?? false
}

/**
 * Reads a flag that carries a value, as the raw string the operator typed.
 *
 * Deliberately does not convert: `Number('')` is 0, so coercing here would turn
 * `--accountIndex "$UNSET_VAR"` into account 0 before any validator can refuse
 * it. An empty assignment is returned as `''` rather than as absence, for the
 * same reason.
 *
 * @param argv - Raw arguments, normally `process.argv`.
 * @param name - Both spellings of the flag.
 * @returns What was passed, or undefined when the flag is absent.
 * @throws If the flag appears more than once, or appears with no value at all.
 */
export const readValueFlag = (
  argv: string[],
  name: IFlagName
): string | undefined => {
  const occurrence = uniqueOccurrence(argv, name)
  if (!occurrence) return undefined

  // Refused for the same reason the boolean reader refuses it: `--no-x=3` has no
  // coherent reading, and the two readers ruling opposite ways on one flag shape
  // is how a value gets read where it should have been rejected.
  if (occurrence.negated)
    throw new Error(
      `--no-${name.camel} is not a form of --${name.camel}; pass --${name.camel} <value>.`
    )

  const value = occurrence.assigned ?? occurrence.following
  if (value === undefined)
    throw new Error(
      `--${name.camel} needs a value, e.g. --${name.camel} <value>.`
    )

  return value
}

/**
 * Reads every occurrence of a value flag, in the order given.
 *
 * For a flag that may legitimately repeat, such as paired `--to`/`--calldata`:
 * citty keeps only the last occurrence, which would silently drop every call
 * but one from a batch.
 *
 * @param argv - Raw arguments, normally `process.argv`.
 * @param name - Both spellings of the flag.
 * @returns Each value passed, or an empty array when the flag is absent.
 * @throws If any occurrence is negated or has no value.
 */
export const readRepeatedValueFlag = (
  argv: string[],
  name: IFlagName
): string[] =>
  occurrences(argv, name).map((occurrence) => {
    if (occurrence.negated)
      throw new Error(
        `--no-${name.camel} is not a form of --${name.camel}; pass --${name.camel} <value>.`
      )
    const value = occurrence.assigned ?? occurrence.following
    if (value === undefined)
      throw new Error(
        `--${name.camel} needs a value, e.g. --${name.camel} <value>.`
      )
    return value
  })
