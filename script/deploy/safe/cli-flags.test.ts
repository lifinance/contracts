import { execFileSync } from 'child_process'
import { readFileSync } from 'fs'
import { join } from 'path'

import {
  describe,
  expect,
  it,
  // eslint-disable-next-line import/no-unresolved
} from 'bun:test'
import { defineCommand, runCommand } from 'citty'

import {
  flagIsOn,
  readBooleanFlag,
  readOptOutFlag,
  readRepeatedValueFlag,
  readValueFlag,
  refuseAmbiguousFlags,
  runMain,
} from './cli-flags'

const LEDGER_LIVE = { camel: 'ledgerLive', kebab: 'ledger-live' } as const

describe('readBooleanFlag', () => {
  const read = (...argv: string[]) => readBooleanFlag(argv, LEDGER_LIVE)

  it('reads a bare flag as true, in either spelling', () => {
    expect(read('--ledgerLive')).toBe(true)
    expect(read('--ledger-live')).toBe(true)
  })

  it('is false when absent', () => {
    expect(read()).toBe(false)
    expect(read('--network', 'mainnet')).toBe(false)
  })

  it.each([
    ['assigned true', ['--ledgerLive=true'], true],
    ['assigned true, kebab', ['--ledger-live=true'], true],
    ['assigned false', ['--ledgerLive=false'], false],
    ['assigned false, kebab', ['--ledger-live=false'], false],
    ['space-separated true', ['--ledgerLive', 'true'], true],
    ['space-separated false', ['--ledgerLive', 'false'], false],
    ['negated', ['--no-ledgerLive'], false],
    ['negated, kebab', ['--no-ledger-live'], false],
  ])('reads %s', (_label, argv, expected) => {
    expect(readBooleanFlag(argv, LEDGER_LIVE)).toBe(expected)
  })

  it.each([
    ['=no', ['--ledgerLive=no']],
    ['=yes', ['--ledgerLive=yes']],
    ['=1', ['--ledger-live=1']],
    ['=0', ['--ledgerLive=0']],
    ['=off', ['--ledgerLive=off']],
    ['=TRUE, wrong case', ['--ledgerLive=TRUE']],
    ['an empty assignment', ['--ledgerLive=']],
    ['a space-separated no', ['--ledgerLive', 'no']],
    ['a space-separated 1', ['--ledger-live', '1']],
  ])('refuses %s rather than guessing', (_label, argv) => {
    expect(() => readBooleanFlag(argv, LEDGER_LIVE)).toThrow(
      /accepts no value, 'true' or 'false'/
    )
  })

  it('refuses the flag twice, rather than silently taking one of them', () => {
    expect(() => read('--ledgerLive=false', '--ledgerLive')).toThrow(
      /given more than once/
    )
    expect(() => read('--ledger-live', '--ledgerLive')).toThrow(
      /given more than once/
    )
    expect(() => read('--ledgerLive', '--no-ledgerLive')).toThrow(
      /given more than once/
    )
  })

  it('does not mistake a longer flag that starts with the same name', () => {
    expect(read('--ledgerLiveExtra')).toBe(false)
    expect(read('--ledger-live-extra=true')).toBe(false)
  })

  it("does not read the flag name out of another argument's value", () => {
    // A reason or a path can legitimately contain the text.
    expect(read('--reason', 'switch to --ledgerLive next time')).toBe(false)
    expect(read('--reason=--ledgerLive')).toBe(false)
  })

  it('ignores everything after a bare -- terminator', () => {
    expect(read('--', '--ledgerLive')).toBe(false)
  })

  it("treats a following flag as absence, not as this flag's value", () => {
    expect(read('--ledgerLive', '--network')).toBe(true)
  })
})

describe('readValueFlag', () => {
  const ACCOUNT = { camel: 'accountIndex', kebab: 'account-index' } as const
  const read = (...argv: string[]) => readValueFlag(argv, ACCOUNT)

  it('reads an assigned and a space-separated value, both spellings', () => {
    expect(read('--accountIndex=4')).toBe('4')
    expect(read('--account-index=4')).toBe('4')
    expect(read('--accountIndex', '4')).toBe('4')
    expect(read('--account-index', '4')).toBe('4')
  })

  it('is undefined when absent', () => {
    expect(read()).toBeUndefined()
  })

  it('returns an empty assignment as an empty string, not as absent', () => {
    // `--accountIndex=` must reach the validator as a value the operator typed,
    // so it can be refused; reporting absence would silently default it to 0.
    expect(read('--accountIndex=')).toBe('')
  })

  it('refuses a valueless flag rather than reporting an empty value', () => {
    // citty hands a bare `--derivationPath` back as `''`, which is falsy, so
    // the resolver dropped it and derived from the default path instead.
    expect(() => read('--accountIndex')).toThrow(/needs a value/)
    expect(() => read('--accountIndex', '--network')).toThrow(/needs a value/)
  })

  it('refuses the flag twice', () => {
    expect(() => read('--accountIndex=1', '--account-index=2')).toThrow(
      /given more than once/
    )
  })

  it('keeps a value that itself contains an equals sign', () => {
    const PATH = { camel: 'derivationPath', kebab: 'derivation-path' } as const
    expect(readValueFlag(['--derivationPath=m/44=1'], PATH)).toBe('m/44=1')
  })

  it('keeps a negative-looking value for the validator to judge', () => {
    expect(read('--accountIndex=-1')).toBe('-1')
  })
})

describe('readBooleanFlag — flags that default on', () => {
  const LEDGER = { camel: 'ledger', kebab: 'ledger' } as const
  const read = (...argv: string[]) =>
    readBooleanFlag(argv, LEDGER, { whenAbsent: true })

  it('is on when absent', () => {
    // confirm-safe-tx signs with a Ledger unless told otherwise, so absence
    // must not read as off.
    expect(read()).toBe(true)
  })

  it('is off when explicitly negated or assigned false', () => {
    expect(read('--no-ledger')).toBe(false)
    expect(read('--ledger=false')).toBe(false)
    expect(read('--ledger', 'false')).toBe(false)
  })

  it('is on when passed bare or assigned true', () => {
    expect(read('--ledger')).toBe(true)
    expect(read('--ledger=true')).toBe(true)
  })

  it('still refuses a value it cannot read', () => {
    expect(() => read('--ledger=yes')).toThrow(/accepts no value/)
  })
})

describe('readBooleanFlag — the negated spelling takes no value', () => {
  it.each([
    ['--no-ledgerLive=false', ['--no-ledgerLive=false']],
    ['--no-ledgerLive=true', ['--no-ledgerLive=true']],
    ['--no-ledger-live false', ['--no-ledger-live', 'false']],
  ])(
    'refuses %s, a double negative with no obvious reading',
    (_label, argv) => {
      expect(() => readBooleanFlag(argv, LEDGER_LIVE)).toThrow(/takes no value/)
    }
  )
})

describe('readValueFlag — the negated spelling is not a form of the flag', () => {
  const ACCOUNT = { camel: 'accountIndex', kebab: 'account-index' } as const

  it.each([
    ['--no-accountIndex=3', ['--no-accountIndex=3']],
    ['--no-account-index 3', ['--no-account-index', '3']],
  ])('refuses %s', (_label, argv) => {
    // The boolean reader refuses this shape; the value reader used to accept it
    // and return '3'. Two readers in one module ruling opposite ways on the same
    // spelling is how a value gets read where it should have been rejected.
    expect(() => readValueFlag(argv, ACCOUNT)).toThrow(/not a form of/)
  })
})

/**
 * `flagIsOn` exists for a command body that only sees `args`. These run the
 * real parser, because the failure it guards against — a `--dry-run` that
 * resolves to `false` and broadcasts — is invisible to a test that builds
 * `args` by hand.
 */
const resolveWith =
  (key: string, type: 'boolean' | 'string') =>
  async (
    declaration: Record<string, unknown>,
    ...argv: string[]
  ): Promise<unknown> => {
    let seen: unknown
    await runCommand(
      defineCommand({
        args: { [key]: { type, ...declaration } },
        run: ({ args }) => {
          seen = (args as Record<string, unknown>)[key]
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any,
      { rawArgs: argv }
    )
    return seen
  }

describe('flagIsOn, against citty as it actually resolves flags', () => {
  const resolve = resolveWith('dryRun', 'boolean')

  it('is on for both spellings when the argument declares no default', async () => {
    expect(flagIsOn(await resolve({}, '--dryRun'))).toBe(true)
    expect(flagIsOn(await resolve({}, '--dry-run'))).toBe(true)
    expect(flagIsOn(await resolve({}, '--dry-run=true'))).toBe(true)
  })

  it('is off when the argument is absent, or explicitly false', async () => {
    expect(flagIsOn(await resolve({}))).toBe(false)
    expect(flagIsOn(await resolve({}, '--dry-run=false'))).toBe(false)
    expect(flagIsOn(await resolve({}, '--dryRun=false'))).toBe(false)
    expect(flagIsOn(await resolve({}, '--no-dry-run'))).toBe(false)
  })

  it('stays on when a bare flag is followed by another token', async () => {
    expect(await resolve({}, '--dry-run', 'extra')).toBe(true)
    expect(await resolve({}, '--dry-run', '0')).toBe(true)
    expect(await resolve({}, '--dryRun', 'no')).toBe(true)
  })

  it('lets a repeat through as the last value, which refuseAmbiguousFlags exists to stop', async () => {
    expect(await resolve({}, '--dry-run=true', '--dry-run=false')).toBe(false)
  })

  it('still refuses an array, should a parser ever hand one over', () => {
    expect(() => flagIsOn([true, true])).toThrow(/given more than once/)
    expect(() => flagIsOn(['true', 'false'])).toThrow(/given more than once/)
  })

  it('resolves an unreadable value to on, which is why on must be the safe direction', () => {
    // Fail-safe for --dry-run, fail-dangerous for a flag that widens the run's
    // reach; those go through readBooleanFlag instead.
    expect(flagIsOn(0)).toBe(true)
    expect(flagIsOn('no')).toBe(true)
  })

  it("reads '' as off, for a value argument passed through this reader", () => {
    expect(flagIsOn('')).toBe(false)
    expect(flagIsOn('', { whenAbsent: true })).toBe(false)
  })

  it('honours a declared default in either spelling', async () => {
    expect(await resolve({ default: false }, '--dry-run')).toBe(true)
    expect(await resolve({ default: false }, '--dryRun')).toBe(true)
    expect(await resolve({ default: false })).toBe(false)
  })
})

describe('flagIsOn whenAbsent, against citty as it actually resolves flags', () => {
  const resolve = resolveWith('useCache', 'boolean')
  const on = async (...argv: string[]) =>
    flagIsOn(await resolve({}, ...argv), { whenAbsent: true })

  it('is on when absent', async () => {
    expect(await on()).toBe(true)
    expect(await on('--network', 'mainnet')).toBe(true)
  })

  it('is off for either negated spelling', async () => {
    expect(await on('--no-use-cache')).toBe(false)
    expect(await on('--no-useCache')).toBe(false)
    expect(await on('--use-cache=false')).toBe(false)
    expect(await on('--useCache=false')).toBe(false)
  })

  it('is on when passed bare, in either spelling', async () => {
    expect(await on('--use-cache')).toBe(true)
    expect(await on('--useCache')).toBe(true)
    expect(await on('--use-cache', '0')).toBe(true)
  })

  it('can be switched off in either spelling when the declaration carries the default', async () => {
    expect(await resolve({ default: true }, '--no-use-cache')).toBe(false)
    expect(await resolve({ default: true }, '--no-useCache')).toBe(false)
  })
})

describe('a value argument, against citty as it actually resolves flags', () => {
  const resolve = resolveWith('delaySeconds', 'string')

  it('arrives as a string in either spelling', async () => {
    expect(await resolve({}, '--delaySeconds', '99')).toBe('99')
    expect(await resolve({}, '--delay-seconds', '99')).toBe('99')
    expect(await resolve({}, '--delay-seconds=99')).toBe('99')
    expect(await resolve({}, '--delay-seconds', '0')).toBe('0')
  })

  it('is undefined when absent', async () => {
    expect(await resolve({})).toBeUndefined()
  })

  it('lets the passed value beat a declared default in either spelling', async () => {
    expect(await resolve({ default: '5' }, '--delay-seconds', '99')).toBe('99')
    expect(await resolve({ default: '5' }, '--delaySeconds', '99')).toBe('99')
    expect(await resolve({ default: '5' })).toBe('5')
  })
})

describe('refuseAmbiguousFlags', () => {
  const run = async (repeatable: string[], ...argv: string[]) => {
    let seen: Record<string, unknown> | undefined
    await runCommand(
      defineCommand({
        args: {
          dryRun: { type: 'boolean' },
          to: { type: 'string' },
          target: { type: 'positional', required: false },
        },
        plugins: [refuseAmbiguousFlags(repeatable)],
        run: ({ args }) => {
          seen = args as Record<string, unknown>
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any,
      { rawArgs: argv }
    )
    return seen
  }

  it('passes a single occurrence through to the command', async () => {
    expect((await run([], '--dry-run', '--to', '0xA'))?.dryRun).toBe(true)
  })

  it('refuses a declared flag given twice, in any spelling, before run()', async () => {
    const refusal = (...argv: string[]) =>
      run([], ...argv).then(
        () => 'ran',
        (e: Error) => e.message
      )
    expect(await refusal('--dry-run', '--dry-run')).toMatch(
      /--dryRun was given more than once/
    )
    expect(await refusal('--dryRun', '--dry-run=false')).toMatch(
      /more than once/
    )
    expect(await refusal('--to', '0xA', '--to=0xB')).toMatch(
      /--to was given more than once/
    )
  })

  it('leaves a flag listed as repeatable to the command', async () => {
    expect((await run(['to'], '--to', '0xA', '--to', '0xB'))?.to).toBe('0xB')
  })

  it('does not count a positional', async () => {
    expect((await run([], 'mainnet'))?.target).toBe('mainnet')
  })
})

describe('refuseAmbiguousFlags, on the shapes citty 0.2 misreads', () => {
  const refusal = async (
    args: Record<string, unknown>,
    ...argv: string[]
  ): Promise<string> => {
    try {
      await runCommand(
        defineCommand({
          args,
          plugins: [refuseAmbiguousFlags()],
          run: () => undefined,
          // eslint-disable-next-line @typescript-eslint/no-explicit-any
        } as any) as any,
        { rawArgs: argv }
      )
      return 'ran'
    } catch (e) {
      return (e as Error).message
    }
  }
  const KEBAB = { 'dry-run': { type: 'boolean' } }
  const ALIASED = { network: { type: 'string', alias: 'n' } }
  const TICKET = { ticket: { type: 'string' }, dryRun: { type: 'boolean' } }
  const APPLY = { apply: { type: 'boolean' } }

  it('counts every spelling of a kebab-declared flag', async () => {
    expect(await refusal(KEBAB, '--dryRun', '--dry-run=false')).toMatch(
      /more than once/
    )
    expect(await refusal(KEBAB, '--dry-run', '--no-dryRun')).toMatch(
      /more than once/
    )
    expect(await refusal(KEBAB, '--dry-run')).toBe('ran')
  })

  it('counts a short alias alongside the long flag', async () => {
    expect(await refusal(ALIASED, '-n', 'a', '--network', 'b')).toMatch(
      /more than once/
    )
    expect(await refusal(ALIASED, '--n', 'a', '--network', 'b')).toMatch(
      /more than once/
    )
    expect(await refusal(ALIASED, '-n', 'a')).toBe('ran')
    expect(await refusal(ALIASED, '--n', 'a')).toBe('ran')
  })

  it('refuses a value flag that would swallow the next flag', async () => {
    expect(await refusal(TICKET, '--ticket', '--dry-run')).toMatch(
      /needs a value/
    )
    expect(await refusal(TICKET, '--ticket', 'EXSC-1', '--dry-run')).toBe('ran')
  })

  it('refuses a value flag with no value at all, which citty reads as empty', async () => {
    expect(await refusal(TICKET, '--dry-run', '--ticket')).toMatch(
      /needs a value/
    )
    expect(await refusal(TICKET, '--ticket=')).toMatch(/needs a value/)
    expect(await refusal(TICKET, '--ticket', '')).toMatch(/needs a value/)
    expect(await refusal(TICKET, '--ticket', '', '--dry-run')).toMatch(
      /needs a value/
    )
    expect(await refusal(TICKET, '--ticket', 'EXSC-1', '--dry-run')).toBe('ran')
    expect(await refusal(TICKET, '--ticket=EXSC-1', '--dry-run')).toBe('ran')
  })

  it('accepts a value that ends in =, such as a padded key in a URL', async () => {
    expect(
      await refusal(TICKET, '--ticket=https://rpc.invalid/?key=YWJjZA==')
    ).toBe('ran')
    expect(await refusal(TICKET, '--ticket', 'YWJjZA==')).toBe('ran')
  })

  it('never repeats the token it refused, which can be a key', async () => {
    const message = await refusal(TICKET, '--ticket', '--privateKey=0xsecret')
    expect(message).toMatch(/needs a value/)
    expect(message).not.toContain('0xsecret')
    expect(
      await refusal({ apply: { type: 'boolean' } }, '--apply=0xsecret')
    ).not.toContain('0xsecret')
  })

  it('refuses a value flag followed by --, which citty takes as its value', async () => {
    expect(
      await refusal(
        TICKET,
        '--ticket',
        '--',
        '--ticket',
        'EXSC-1',
        '--dryRun',
        '--dryRun=false'
      )
    ).toMatch(/needs a value/)
    expect(await refusal(TICKET, '--ticket', 'EXSC-1', '--', '--x')).toBe('ran')
  })

  it('lets a value flag take a negative number or a bare dash', async () => {
    const AMOUNT = { amount: { type: 'string' } }
    expect(await refusal(AMOUNT, '--amount', '-5')).toBe('ran')
    expect(await refusal(AMOUNT, '--amount', '-')).toBe('ran')
  })

  it('refuses a boolean followed by a separate true/false literal', async () => {
    expect(await refusal(APPLY, '--apply', 'false')).toMatch(
      /takes no separate value/
    )
    expect(await refusal(APPLY, '--apply=false')).toBe('ran')
    expect(await refusal(APPLY, '--no-apply')).toBe('ran')
  })

  it('refuses a literal after a negated boolean', async () => {
    expect(await refusal(APPLY, '--no-apply', 'false')).toMatch(
      /takes no separate value/
    )
  })

  it('refuses an attached boolean value citty would read as on', async () => {
    for (const entry of [
      '--apply=0',
      '--apply=no',
      '--apply=off',
      '--apply=FALSE',
    ])
      expect(await refusal(APPLY, entry)).toMatch(/only an exact 'false'/)
    expect(await refusal(APPLY, '--no-apply=true')).toMatch(
      /only an exact 'false'/
    )
    expect(await refusal(APPLY, '--apply=true')).toBe('ran')
  })

  it('never advises a form citty reads as on', async () => {
    const message = await refusal(APPLY, '--apply', '0')
    expect(message).not.toMatch(/--apply=0/)
    expect(message).toMatch(/--no-apply/)
  })

  it('refuses a literal after a boolean when the command takes positionals', async () => {
    const WITH_TARGET = {
      ...APPLY,
      target: { type: 'positional', required: false },
    } as const
    expect(await refusal(WITH_TARGET, '--apply', 'false')).toMatch(
      /put it before --apply/
    )
    expect(await refusal(WITH_TARGET, 'false', '--apply')).toBe('ran')
  })
})

describe('runMain', () => {
  const argv = process.argv
  const withArgv = async (rawArgs: string[], fn: () => Promise<void>) => {
    process.argv = ['bun', 'script', ...rawArgs]
    const exit = process.exit
    const errors: unknown[] = []
    const consoleError = console.error
    // citty's runMain reports a failure and exits instead of throwing.
    process.exit = ((code?: number) => {
      throw new Error(`exit ${code}`)
    }) as typeof process.exit
    console.error = (...a: unknown[]) => errors.push(a)
    try {
      await fn()
    } catch {
      // exit captured above
    } finally {
      process.argv = argv
      process.exit = exit
      console.error = consoleError
    }
    return errors
  }

  it('adds the guard to a subcommand that has none', async () => {
    let ran = false
    const cmd = defineCommand({
      subCommands: {
        go: () =>
          defineCommand({
            args: { ticket: { type: 'string' }, dryRun: { type: 'boolean' } },
            run: () => {
              ran = true
            },
          }),
      },
    })
    await withArgv(['go', '--ticket', '--dry-run'], () => runMain(cmd))
    expect(ran).toBe(false)
  })

  it('keeps an explicit guard and its repeatable list instead of adding a second', async () => {
    let to: unknown
    const cmd = defineCommand({
      args: { to: { type: 'string' } },
      plugins: [refuseAmbiguousFlags(['to'])],
      run: ({ args }) => {
        to = args.to
      },
    })
    await withArgv(['--to', '0xA', '--to', '0xB'], () => runMain(cmd))
    expect(to).toBe('0xB')
    expect(cmd.plugins).toHaveLength(1)
  })
})

describe('every CLI takes runMain from cli-flags', () => {
  it('no script imports runMain from citty directly', () => {
    const root = execFileSync('git', ['rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
    }).trim()
    const files = execFileSync(
      'git',
      ['ls-files', '--', 'script/*.ts', 'tasks/*.ts'],
      { cwd: root, encoding: 'utf8' }
    )
      .split('\n')
      .filter((f) => f && !f.endsWith('script/deploy/safe/cli-flags.ts'))
    expect(files.length).toBeGreaterThan(50)
    const direct = files.filter((f) =>
      /import\s*\{[^}]*\brunMain\b[^}]*\}\s*from\s*'citty'/.test(
        readFileSync(join(root, f), 'utf8')
      )
    )
    expect(direct).toEqual([])
  })
})

describe('readRepeatedValueFlag', () => {
  const TO = { camel: 'to', kebab: 'to' }
  const read = (...argv: string[]) => readRepeatedValueFlag(argv, TO)

  it('returns every occurrence in order, both forms', () => {
    expect(read('--to', '0xA', '--to=0xB', '--other', 'x')).toEqual([
      '0xA',
      '0xB',
    ])
  })

  it('is empty when absent', () => {
    expect(read('--other', 'x')).toEqual([])
  })

  it('refuses an occurrence without a value', () => {
    expect(() => read('--to', '0xA', '--to')).toThrow(/needs a value/)
  })

  it('refuses the negated spelling', () => {
    expect(() => read('--no-to')).toThrow(/is not a form of/)
  })
})

describe('readOptOutFlag', () => {
  const PROPOSE = { camel: 'propose', kebab: 'propose' }

  /** What a command declaring `noPropose` actually receives. */
  const parsedArgs = async (
    ...argv: string[]
  ): Promise<Record<string, unknown>> => {
    let seen: Record<string, unknown> = {}
    await runCommand(
      defineCommand({
        args: { noPropose: { type: 'boolean' } },
        run: ({ args }) => {
          seen = args as Record<string, unknown>
        },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
      }) as any,
      { rawArgs: argv }
    )
    return seen
  }

  const optedOut = (...argv: string[]): boolean => readOptOutFlag(argv, PROPOSE)

  it('reads the kebab spelling citty parses as a negation', async () => {
    // The shape that made this necessary: citty hands the command
    // `{ propose: false }`, so an argument declared as `noPropose` never sees
    // `--no-propose` and the run proposes anyway.
    const parsed = await parsedArgs('--no-propose')

    expect(parsed.noPropose).toBeUndefined()
    expect(optedOut('--no-propose')).toBe(true)
  })

  it('reads the camel spelling, which citty leaves alone', () => {
    expect(optedOut('--noPropose')).toBe(true)
    expect(optedOut('--noPropose=true')).toBe(true)
    expect(optedOut('--noPropose=false')).toBe(false)
  })

  it('is off when neither spelling is given', () => {
    expect(optedOut()).toBe(false)
    expect(optedOut('--step', '2')).toBe(false)
  })

  it('reads an explicit --propose=false as an opt-out', () => {
    expect(optedOut('--propose=false')).toBe(true)
    expect(optedOut('--propose')).toBe(false)
  })

  it('refuses a repeated flag rather than picking a winner', () => {
    expect(() => optedOut('--noPropose', '--noPropose')).toThrow(
      /more than once/
    )
    // `--propose --no-propose` is one flag twice as far as the parser is
    // concerned, so the duplicate check already catches it.
    expect(() => optedOut('--propose', '--no-propose')).toThrow(
      /more than once/
    )
  })

  it('refuses the two spellings contradicting each other', () => {
    // They reach different parser keys, so the duplicate check above does not
    // see this one — and resolving it quietly would drop the explicit
    // `--propose`.
    expect(() => optedOut('--propose', '--noPropose')).toThrow(/disagree/)
    expect(() => optedOut('--noPropose=false', '--no-propose')).toThrow(
      /disagree/
    )
    // Agreeing is redundant, not contradictory.
    expect(optedOut('--noPropose', '--no-propose')).toBe(true)
  })
})
