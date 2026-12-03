/**
 * Reads CLI flags straight from `argv`, refusing any form whose meaning is not
 * unambiguous. Import it in a citty command that reads a signing flag: citty
 * cannot distinguish `--ledgerLive=no` from a bare `--ledgerLive`, drops a
 * `-`-prefixed value (`--accountIndex -1` parses to `''`), and keeps only the
 * last occurrence of a repeated flag, and none of that is recoverable once the
 * command body runs.
 */

import { defineCittyPlugin, type ArgsDef, type CittyPlugin } from 'citty'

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

const toKebab = (camel: string): string =>
  camel.replace(/([a-z0-9])([A-Z])/g, '$1-$2').toLowerCase()

/**
 * Refuses any declared flag that appears more than once, in either spelling.
 *
 * citty keeps only the last occurrence of a repeated flag, so `--dry-run
 * --dry-run=false` reaches the body as a plain `false` and `--to A --to B`
 * as `B`. Neither is detectable from `args`. Add this to every command whose
 * flags decide what the run touches.
 *
 * @param repeatable - Arguments the command reads itself with
 * {@link readRepeatedValueFlag}, and so may legitimately repeat.
 * @returns A plugin for the command's `plugins`.
 */
export const refuseRepeatedFlags = (repeatable: string[] = []): CittyPlugin =>
  defineCittyPlugin({
    name: 'refuse-repeated-flags',
    setup: async ({ rawArgs, cmd }) => {
      const resolved = typeof cmd.args === 'function' ? cmd.args() : cmd.args
      const args: ArgsDef = (await resolved) ?? {}
      for (const [camel, def] of Object.entries(args)) {
        if (def.type === 'positional' || repeatable.includes(camel)) continue
        uniqueOccurrence(rawArgs, { camel, kebab: toKebab(camel) })
      }
    },
  }) as CittyPlugin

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
 * repeat. Pair it with {@link refuseRepeatedFlags} on the command: which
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
 * Needed because mri (under citty) reads a leading `--no-` as *negating* the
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
  // Spelled without a `-` after `no`, so mri leaves it alone and reads it as a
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
