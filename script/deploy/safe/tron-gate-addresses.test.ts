import { describe, expect, it } from 'bun:test'
import { getAddress } from 'viem'

import globalConfig from '../../../config/global.json'
import { EnvironmentEnum } from '../../common/types'
import { getDeploymentRecord } from '../../utils/deploymentHelpers'

import {
  gateAddressInputsForNetwork,
  tronDeploymentsAsHex,
  tronHex,
  withTronWallets,
} from './tron-gate-addresses'

const TIMELOCK_BASE58 = 'TBzBFjsCh3LJh9avAKy9oF3StZMn4hUBhu'
const TIMELOCK_HEX = '0x161f35951702e93ffee662ed16fb538c283462a5'
const REFUND_BASE58 = 'TBvVg3Aam5QP2XE3XCatgatjefXvsYf6yD'
const REFUND_HEX = '0x156cebba59deb2cb23742f70dcb0a11cc775591f'
/** Checksum-valid base58 under version byte 0x42, not Tron's 0x41. */
const OTHER_VERSION_BASE58 = 'TbKcWzjyNreUq3ub5hQFKUbCX7wyoDAGww'

describe('tronHex', () => {
  it('converts base58 to checksummed hex', () => {
    expect(tronHex('tron', TIMELOCK_BASE58).toLowerCase()).toBe(TIMELOCK_HEX)
  })

  it('passes an address already spelled as hex through, checksummed', () => {
    expect(tronHex('tron', REFUND_HEX)).toBe(getAddress(REFUND_HEX))
  })

  it('throws on a checksum-valid address under another version byte', () => {
    expect(() => tronHex('tron', OTHER_VERSION_BASE58)).toThrow(
      'version byte is not 0x41'
    )
  })
})

describe('tronDeploymentsAsHex', () => {
  it('spells every base58 address as hex and leaves hex alone', () => {
    const hex = tronDeploymentsAsHex('tron', {
      LiFiTimelockController: TIMELOCK_BASE58,
      Already: REFUND_HEX,
    })
    expect(String(hex['LiFiTimelockController']).toLowerCase()).toBe(
      TIMELOCK_HEX
    )
    expect(hex['Already']).toBe(REFUND_HEX)
  })

  // A value passed through would drop out of the gate's address index, so the
  // contract it names would go unread rather than fail.
  it.each([
    ['a truncated base58 address', TIMELOCK_BASE58.slice(0, -1)],
    ['a non-address string', 'Timelock'],
    ['a number', 3],
  ])('throws on %s', (_what, value) => {
    expect(() => tronDeploymentsAsHex('tron', { LiFiDiamond: value })).toThrow(
      'LiFiDiamond is not a Tron or hex address'
    )
  })

  it('throws on a base58-shaped value whose checksum fails', () => {
    const broken = `${TIMELOCK_BASE58.slice(0, -1)}v`
    expect(() => tronDeploymentsAsHex('tron', { Broken: broken })).toThrow()
  })

  it('throws on a checksum-valid address under another version byte', () => {
    expect(() =>
      tronDeploymentsAsHex('tron', { Other: OTHER_VERSION_BASE58 })
    ).toThrow('version byte is not 0x41')
  })
})

describe('withTronWallets', () => {
  it('replaces every EVM wallet with its Tron counterpart, in hex', () => {
    const config = withTronWallets('tron', {
      refundWallet: '0x0000000000000000000000000000000000000001',
      safeOwners: ['0x0000000000000000000000000000000000000002'],
      tronWallets: { refundWallet: REFUND_BASE58 },
    })
    expect(String(config['refundWallet']).toLowerCase()).toBe(REFUND_HEX)
    expect(config['safeOwners']).toEqual([
      '0x0000000000000000000000000000000000000002',
    ])
  })

  it('throws when the config has no tronWallets', () => {
    expect(() => withTronWallets('tron', {})).toThrow('no tronWallets')
  })

  it('throws when tronWallets lacks a wallet the EVM config names', () => {
    expect(() =>
      withTronWallets('tron', {
        refundWallet: '0x0000000000000000000000000000000000000001',
        withdrawWallet: '0x0000000000000000000000000000000000000003',
        tronWallets: { refundWallet: REFUND_BASE58 },
      })
    ).toThrow('tronWallets.withdrawWallet')
  })

  it('throws on a Tron wallet that is not a valid address', () => {
    expect(() =>
      withTronWallets('tron', {
        refundWallet: '0x0000000000000000000000000000000000000001',
        tronWallets: { refundWallet: 'Tbroken' },
      })
    ).toThrow('tronWallets.refundWallet')
  })

  it('throws on a Tron wallet under another version byte', () => {
    expect(() =>
      withTronWallets('tron', {
        refundWallet: '0x0000000000000000000000000000000000000001',
        tronWallets: { refundWallet: OTHER_VERSION_BASE58 },
      })
    ).toThrow('version byte is not 0x41')
  })
})

describe('gateAddressInputsForNetwork', () => {
  const EVM_WALLET = '0x0000000000000000000000000000000000000001'

  it('returns EVM inputs unchanged', () => {
    const inputs = {
      deployments: { LiFiDiamond: TIMELOCK_HEX },
      pinnedDeployments: { LiFiDiamond: TIMELOCK_HEX },
      globalConfig: { refundWallet: EVM_WALLET },
    }
    expect(gateAddressInputsForNetwork('mainnet', inputs)).toBe(inputs)
  })

  it('spells every Tron input as hex, with the Tron wallets', () => {
    const converted = gateAddressInputsForNetwork('tron', {
      deployments: { LiFiTimelockController: TIMELOCK_BASE58 },
      pinnedDeployments: { LiFiTimelockController: TIMELOCK_BASE58 },
      globalConfig: {
        refundWallet: EVM_WALLET,
        tronWallets: { refundWallet: REFUND_BASE58 },
      },
    })
    expect(converted.deployments['LiFiTimelockController']).toBe(
      getAddress(TIMELOCK_HEX)
    )
    expect(converted.pinnedDeployments?.['LiFiTimelockController']).toBe(
      getAddress(TIMELOCK_HEX)
    )
    expect(converted.globalConfig['refundWallet']).toBe(getAddress(REFUND_HEX))
  })

  // What both gate call sites hand over on Tron: the real record, loaded the
  // way they load it, and the real global config.
  it('converts the checked-in Tron record and wallets', async () => {
    const deployments = await getDeploymentRecord(
      'tron',
      EnvironmentEnum.production
    )
    const converted = gateAddressInputsForNetwork('tron', {
      deployments,
      pinnedDeployments: deployments,
      globalConfig: globalConfig as unknown as Record<string, unknown>,
    })
    expect(Object.keys(converted.deployments)).toEqual(Object.keys(deployments))
    for (const value of Object.values(converted.deployments))
      expect(String(value)).toMatch(/^0x[0-9a-fA-F]{40}$/)
  })

  // A missing pinned read must stay missing: filling it would let the branch's
  // own record decide the expectation the pinned side exists to hold.
  it('leaves an absent pinned record absent on Tron', () => {
    const converted = gateAddressInputsForNetwork('tron', {
      deployments: { LiFiTimelockController: TIMELOCK_BASE58 },
      globalConfig: { tronWallets: {} },
    })
    expect('pinnedDeployments' in converted).toBe(false)
  })
})
