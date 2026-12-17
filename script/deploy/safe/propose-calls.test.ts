import * as fs from 'fs'
import * as os from 'os'
import * as path from 'path'

import {
  afterAll,
  describe,
  expect,
  it,
  // eslint-disable-next-line import/no-unresolved
} from 'bun:test'
import { defineCommand, runCommand } from 'citty'
import type { Hex } from 'viem'

import { readRepeatedValueFlag } from './cli-flags'
import { normalizeProposeCalls } from './propose-calls'

const TARGET_A = '0x1111111111111111111111111111111111111111'
const TARGET_B = '0x2222222222222222222222222222222222222222'
const CALLDATA_REMOVE = '0xdeadbeef'
const CALLDATA_ADD = '0xcafebabe'

describe('normalizeProposeCalls', () => {
  it('normalizes a single to/calldata pair', () => {
    const { targets, calldatas } = normalizeProposeCalls({
      to: TARGET_A,
      calldata: CALLDATA_REMOVE,
    })
    expect(targets).toEqual([TARGET_A])
    expect(calldatas).toEqual([CALLDATA_REMOVE])
  })

  it('normalizes multiple pairs with timelock, preserving order', () => {
    const { targets, calldatas } = normalizeProposeCalls({
      to: [TARGET_A, TARGET_B],
      calldata: [CALLDATA_REMOVE, CALLDATA_ADD],
      timelock: true,
    })
    expect(targets).toEqual([TARGET_A, TARGET_B])
    expect(calldatas).toEqual([CALLDATA_REMOVE, CALLDATA_ADD])
  })

  it('rejects multiple pairs without --timelock', () => {
    expect(() =>
      normalizeProposeCalls({
        to: [TARGET_A, TARGET_B],
        calldata: [CALLDATA_REMOVE, CALLDATA_ADD],
      })
    ).toThrow(/require --timelock/)
  })

  it('rejects mismatched to/calldata counts', () => {
    expect(() =>
      normalizeProposeCalls({
        to: [TARGET_A, TARGET_B],
        calldata: [CALLDATA_REMOVE],
        timelock: true,
      })
    ).toThrow(/must match/)
  })

  it('rejects missing calldata and calldataFile', () => {
    expect(() => normalizeProposeCalls({ to: TARGET_A })).toThrow(
      /--calldata or --calldataFile/
    )
  })

  it('rejects an invalid target address', () => {
    expect(() =>
      normalizeProposeCalls({ to: '0xnot-an-address', calldata: '0x' })
    ).toThrow(/not a valid address/)
  })

  it('rejects non-hex calldata (viem would silently zero-pad it)', () => {
    expect(() =>
      normalizeProposeCalls({ to: TARGET_A, calldata: 'deadbeef' as never })
    ).toThrow(/not well-formed hex/)
  })

  it('allows empty calldata (0x) for a single call (nonce-gap filler)', () => {
    const { calldatas } = normalizeProposeCalls({
      to: TARGET_A,
      calldata: '0x',
    })
    expect(calldatas).toEqual(['0x'])
  })

  it('rejects empty calldata (0x) inside a multi-call batch', () => {
    expect(() =>
      normalizeProposeCalls({
        to: [TARGET_A, TARGET_B],
        calldata: [CALLDATA_REMOVE, '0x'],
        timelock: true,
      })
    ).toThrow(/empty payloads are not allowed in multi-call/)
  })

  describe('calldataFile', () => {
    const tmpFile = path.join(os.tmpdir(), `propose-calls-test-${process.pid}`)
    fs.writeFileSync(tmpFile, `${CALLDATA_REMOVE}\n`)
    afterAll(() => fs.rmSync(tmpFile, { force: true }))

    it('loads and trims calldata from file', () => {
      const { calldatas } = normalizeProposeCalls({
        to: TARGET_A,
        calldataFile: tmpFile,
      })
      expect(calldatas).toEqual([CALLDATA_REMOVE])
    })

    it('rejects calldataFile combined with multiple pairs', () => {
      expect(() =>
        normalizeProposeCalls({
          to: [TARGET_A, TARGET_B],
          calldataFile: tmpFile,
          timelock: true,
        })
      ).toThrow(/cannot be combined with multiple/)
    })

    it('rejects a missing calldata file', () => {
      expect(() =>
        normalizeProposeCalls({
          to: TARGET_A,
          calldataFile: `${tmpFile}-does-not-exist`,
        })
      ).toThrow(/Calldata file not found/)
    })

    it('rejects calldata and calldataFile provided together', () => {
      expect(() =>
        normalizeProposeCalls({
          to: TARGET_A,
          calldata: CALLDATA_REMOVE,
          calldataFile: tmpFile,
        })
      ).toThrow(/either --calldata or --calldataFile, not both/)
    })

    it('treats an empty --calldata default as absent alongside calldataFile', () => {
      const { calldatas } = normalizeProposeCalls({
        to: TARGET_A,
        calldata: '' as never,
        calldataFile: tmpFile,
      })
      expect(calldatas).toEqual([CALLDATA_REMOVE])
    })
  })

  // citty keeps only the last value of a repeated flag, so a combined proposal
  // read from `args` would silently drop every inner call but one. The CLI
  // reads --to/--calldata from argv instead; this pins both halves.
  describe('repeated --to/--calldata', () => {
    const rawArgs = [
      '--to',
      TARGET_A,
      '--calldata',
      CALLDATA_REMOVE,
      '--to',
      TARGET_B,
      '--calldata',
      CALLDATA_ADD,
    ]

    it('reach the proposal in full through the argv reader', () => {
      const calls = normalizeProposeCalls({
        to: readRepeatedValueFlag(rawArgs, { camel: 'to', kebab: 'to' }),
        calldata: readRepeatedValueFlag(rawArgs, {
          camel: 'calldata',
          kebab: 'calldata',
        }) as Hex[],
        timelock: true,
      })
      expect(calls.targets).toEqual([TARGET_A, TARGET_B])
      expect(calls.calldatas).toEqual([CALLDATA_REMOVE, CALLDATA_ADD])
    })

    it('collapse to the last value in citty, which is why args.to is not read', async () => {
      let parsedTo: unknown
      await runCommand(
        defineCommand({
          args: { to: { type: 'string' }, calldata: { type: 'string' } },
          run({ args }) {
            parsedTo = args.to
          },
        }),
        { rawArgs }
      )
      expect(parsedTo).toBe(TARGET_B)
    })

    // The two tests above hold only if the real CLIs are wired this way:
    // without the repeatable list every multi-call proposal is refused, and
    // reading args.to collapses it to its last call.
    it.each([
      ['EVM', path.join(import.meta.dir, 'propose-to-safe.ts')],
      [
        'Tron',
        path.join(import.meta.dir, '..', 'tron', 'propose-to-safe-tron.ts'),
      ],
    ])('are read from argv by the %s propose CLI', (_, file) => {
      const source = fs.readFileSync(file, 'utf8')
      expect(source).toMatch(
        /refuseAmbiguousFlags\(\s*\[\s*'to',\s*'calldata'\s*\]\s*\)/
      )
      for (const flag of ['to', 'calldata'])
        expect(source).toMatch(
          new RegExp(
            `readRepeatedValueFlag\\(\\s*process\\.argv,\\s*\\{\\s*camel:\\s*'${flag}',\\s*kebab:\\s*'${flag}'`
          )
        )
      expect(source).not.toMatch(/\bargs\.to\b/)
      expect(source).not.toMatch(/(?:to|calldata):\s*args\.(?:to|calldata)\b/)
    })
  })
})
