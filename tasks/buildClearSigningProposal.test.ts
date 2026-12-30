/**
 * Tests for how the proposal groups the members of a struct array: which
 * fields go into a bundled group, where the group sits, and which shapes are
 * refused.
 */
// eslint-disable-next-line import/no-unresolved
import { describe, expect, it } from 'bun:test'

import {
  bundleStructArrays,
  type IField,
  type IFormatEntry,
} from './buildClearSigningProposal'

const INPUT: IField = {
  path: '_swapData.[].fromAmount',
  label: 'Swap Step Input',
  format: 'tokenAmount',
  params: { tokenPath: '_swapData.[].sendingAssetId' },
  visible: 'always',
}
const TAKEN: IField = {
  path: '_swapData.[].requiresDeposit',
  label: 'Swap Step Taken From Wallet',
  format: 'raw',
  visible: 'always',
}
const MIN_AMOUNT: IField = {
  path: '_bridgeData.minAmount',
  label: 'Minimum to Bridge',
  visible: 'always',
}
const HIDDEN_CALL_DATA: IField = {
  path: '_swapData.[].callData',
  label: 'Swap Data Call Data',
  visible: 'never',
}
const CALL_TARGET: IField = {
  path: '_squidData.sourceCalls.[].target',
  label: 'Source Call Target',
  visible: 'always',
}
const CALL_DATA: IField = {
  path: '_squidData.sourceCalls.[].callData',
  label: 'Source Call Data',
  visible: 'always',
}

function entry(...fields: IField[]): IFormatEntry {
  return { intent: 'Swap & Bridge', fields }
}

describe('bundleStructArrays', () => {
  it('groups the shown members of an array where the first one was', () => {
    const result = bundleStructArrays(
      entry(INPUT, TAKEN, MIN_AMOUNT, HIDDEN_CALL_DATA)
    )

    expect(result.fields).toEqual([
      { iteration: 'bundled', fields: [INPUT, TAKEN] },
      MIN_AMOUNT,
      HIDDEN_CALL_DATA,
    ])
  })

  it('keeps the rest of the entry', () => {
    const result = bundleStructArrays({
      intent: 'Bridge',
      interpolatedIntent: 'Bridge {_bridgeData.minAmount}',
      fields: [MIN_AMOUNT],
    })

    expect(result).toEqual({
      intent: 'Bridge',
      interpolatedIntent: 'Bridge {_bridgeData.minAmount}',
      fields: [MIN_AMOUNT],
    })
  })

  it('pulls a later member up into the group', () => {
    const result = bundleStructArrays(entry(INPUT, MIN_AMOUNT, TAKEN))

    expect(result.fields).toEqual([
      { iteration: 'bundled', fields: [INPUT, TAKEN] },
      MIN_AMOUNT,
    ])
  })

  it('gives each array its own group', () => {
    const result = bundleStructArrays(
      entry(INPUT, TAKEN, CALL_TARGET, CALL_DATA)
    )

    expect(result.fields).toEqual([
      { iteration: 'bundled', fields: [INPUT, TAKEN] },
      { iteration: 'bundled', fields: [CALL_TARGET, CALL_DATA] },
    ])
  })

  it('leaves an array with one shown member ungrouped', () => {
    const fields = [INPUT, MIN_AMOUNT, HIDDEN_CALL_DATA]

    expect(bundleStructArrays(entry(...fields)).fields).toEqual(fields)
  })

  it('groups an optional member with the others', () => {
    const optional: IField = { ...TAKEN, visible: 'optional' }

    expect(bundleStructArrays(entry(INPUT, optional)).fields).toEqual([
      { iteration: 'bundled', fields: [INPUT, optional] },
    ])
  })

  it('does not change the entry it is given', () => {
    const original = entry(INPUT, TAKEN, MIN_AMOUNT)
    const snapshot = structuredClone(original)

    bundleStructArrays(original)

    expect(original).toEqual(snapshot)
  })

  it.each([
    [
      'a conditional member',
      { ...TAKEN, visible: { ifNotIn: [0] } } satisfies IField,
    ],
    [
      'a member inside a nested array',
      {
        path: '_swapData.[].hops.[].pool',
        label: 'Pool',
        visible: 'always',
      } satisfies IField,
    ],
  ])('refuses to group %s', (_name, member) => {
    expect(() => bundleStructArrays(entry(INPUT, member))).toThrow(
      /not supported/
    )
  })
})
