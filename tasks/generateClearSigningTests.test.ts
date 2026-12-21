/**
 * Tests for how the fixture check reads ERC-7730 bundled field groups: which
 * fields it checks for a real value, which shapes it refuses, and which label
 * sequences it accepts for a group.
 */
// eslint-disable-next-line import/no-unresolved
import { describe, expect, it } from 'bun:test'

import {
  checkVisibleFields,
  flattenFields,
  labelsMatch,
  type DescriptorEntry,
  type IDescriptorFormat,
} from './generateClearSigningTests'

const BRIDGE_DATA =
  '(bytes32 transactionId, string bridge, string integrator, address referrer, address sendingAssetId, address receiver, uint256 minAmount, uint256 destinationChainId, bool hasSourceSwaps, bool hasDestinationCall) _bridgeData'
const SWAP_DATA =
  '(address callTo, address approveTo, address sendingAssetId, address receivingAssetId, uint256 fromAmount, bytes callData, bool requiresDeposit)[] _swapData'
const SWAP_AND_BRIDGE = `swapAndStartBridgeTokensViaExample(${BRIDGE_DATA}, ${SWAP_DATA})`

const INPUT = {
  path: '_swapData.[].fromAmount',
  label: 'Swap Step Input',
  visible: 'always',
}
const TAKEN = {
  path: '_swapData.[].requiresDeposit',
  label: 'Swap Step Taken From Wallet',
  visible: 'always',
}
const MIN_AMOUNT = {
  path: '_bridgeData.minAmount',
  label: 'Minimum to Bridge',
  visible: 'always',
}
const HIDDEN_CALL_DATA = {
  path: '_swapData.[].callData',
  label: 'Swap Data Call Data',
  visible: 'never',
}

function format(...fields: DescriptorEntry[]): IDescriptorFormat {
  return { fields }
}

function bundled(...fields: DescriptorEntry[]): DescriptorEntry {
  return { iteration: 'bundled', fields } as DescriptorEntry
}

const I = INPUT.label
const T = TAKEN.label
const M = MIN_AMOUNT.label

describe('flattenFields', () => {
  it('puts the members of a group in its place', () => {
    const flat = flattenFields(
      format(bundled(INPUT, TAKEN), MIN_AMOUNT, HIDDEN_CALL_DATA)
    )

    expect(flat.map((field) => field.path)).toEqual([
      INPUT.path,
      TAKEN.path,
      MIN_AMOUNT.path,
      HIDDEN_CALL_DATA.path,
    ])
  })

  it.each([
    [
      'a group with a path',
      { path: '_swapData.[]', iteration: 'bundled', fields: [INPUT] },
      /without a path/,
    ],
    [
      'a sequential group',
      { iteration: 'sequential', fields: [INPUT] },
      /only "iteration": "bundled"/,
    ],
    [
      'a group with a label',
      { label: 'Swap Steps', iteration: 'bundled', fields: [INPUT] },
      /without a path or label/,
    ],
    ['an empty group', { iteration: 'bundled', fields: [] }, /at least one/],
    ['a group without fields', { iteration: 'bundled' }, /at least one/],
    [
      'a nested group',
      { iteration: 'bundled', fields: [bundled(INPUT)] },
      /cannot be nested/,
    ],
    [
      'a hidden member',
      { iteration: 'bundled', fields: [INPUT, HIDDEN_CALL_DATA] },
      /must be shown/,
    ],
    [
      'a member inside a nested array',
      {
        iteration: 'bundled',
        fields: [
          INPUT,
          {
            path: '_swapData.[].hops.[].pool',
            label: 'Pool',
            visible: 'always',
          },
        ],
      },
      /nested array/,
    ],
    [
      'a conditional member',
      {
        iteration: 'bundled',
        fields: [INPUT, { ...TAKEN, visible: { ifNotIn: [false] } }],
      },
      /must be shown/,
    ],
  ])('refuses %s', (_name, group, message) => {
    expect(() =>
      flattenFields(format(group as unknown as DescriptorEntry))
    ).toThrow(message)
  })
})

describe('checkVisibleFields', () => {
  it('accepts a group whose members render real values', () => {
    const problems = checkVisibleFields({
      [SWAP_AND_BRIDGE]: format(bundled(INPUT, TAKEN), MIN_AMOUNT),
    })

    expect(problems).toEqual([])
  })

  it('names a format whose group it cannot model, and checks the others', () => {
    const problems = checkVisibleFields({
      [SWAP_AND_BRIDGE]: format(bundled(INPUT, HIDDEN_CALL_DATA)),
      [`startBridgeTokensViaExample(${BRIDGE_DATA})`]: format({
        path: '_bridgeData.referrer',
        label: 'Referrer',
        visible: 'always',
      }),
    })

    expect(problems).toEqual([
      `${SWAP_AND_BRIDGE}: unsupported field group member "Swap Data Call Data" (_swapData.[].callData): every member of a bundled group must be shown`,
      'startBridgeTokensViaExample: "Referrer" (_bridgeData.referrer) would render as 0x0000000000000000000000000000000000000000',
    ])
  })

  it('checks the members of a group like any other field', () => {
    const problems = checkVisibleFields({
      [SWAP_AND_BRIDGE]: format(
        bundled(INPUT, {
          path: '_swapData.[].renamed',
          label: 'Renamed Member',
          visible: 'always',
        })
      ),
    })

    expect(problems).toEqual([
      'swapAndStartBridgeTokensViaExample: "Renamed Member" (_swapData.[].renamed) does not resolve against the generated arguments',
    ])
  })
})

describe('labelsMatch', () => {
  const grouped = format(bundled(INPUT, TAKEN), MIN_AMOUNT, HIDDEN_CALL_DATA)

  it.each([
    ['no element', [M]],
    ['one element', [I, T, M]],
    ['two elements, one after the other', [I, T, I, T, M]],
  ])('accepts %s of a group', (_name, asserted) => {
    expect(labelsMatch(grouped, asserted)).toBe(true)
  })

  it.each([
    ['labels in per-member order', [I, I, T, T, M]],
    ['a partial final element', [I, T, I, M]],
    ['a missing field after the group', [I, T]],
    ['an extra label', [I, T, M, M]],
  ])('rejects %s', (_name, asserted) => {
    expect(labelsMatch(grouped, asserted)).toBe(false)
  })

  it('rejects a partial element when the group is last', () => {
    expect(labelsMatch(format(bundled(INPUT, TAKEN)), [I, T, I])).toBe(false)
  })

  it('expects an optional member of a group in every element', () => {
    const optional = format(
      bundled(INPUT, { ...TAKEN, visible: 'optional' }),
      MIN_AMOUNT
    )

    expect(labelsMatch(optional, [I, T, M])).toBe(true)
    expect(labelsMatch(optional, [I, M])).toBe(false)
  })

  it('still repeats an ungrouped array field per element', () => {
    const ungrouped = format(INPUT, MIN_AMOUNT)

    expect(labelsMatch(ungrouped, [I, I, M])).toBe(true)
    expect(labelsMatch(ungrouped, [M])).toBe(true)
  })
})
