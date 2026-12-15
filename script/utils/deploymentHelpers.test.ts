import {
  describe,
  expect,
  it,
  // eslint-disable-next-line import/no-unresolved, import/order
} from 'bun:test'

import { type SupportedChain, EnvironmentEnum } from '../common/types'

import {
  getDeploymentRecord,
  getDeployments,
  getDeploymentsFilePath,
} from './deploymentHelpers'

describe('getDeploymentsFilePath', () => {
  it('resolves the production file inside deployments/', () => {
    expect(
      getDeploymentsFilePath('mainnet', EnvironmentEnum.production)
    ).toEndWith('/deployments/mainnet.json')
  })

  it('resolves the staging file inside deployments/', () => {
    expect(
      getDeploymentsFilePath('mainnet', EnvironmentEnum.staging)
    ).toEndWith('/deployments/mainnet.staging.json')
  })

  it('refuses a chain name that would escape deployments/', () => {
    expect(() =>
      getDeploymentsFilePath(
        '../../config/networks' as SupportedChain,
        EnvironmentEnum.production
      )
    ).toThrow('Invalid network name')
  })
})

describe('getDeployments', () => {
  it('loads the deployments file for a chain and environment', async () => {
    const deployments = await getDeployments(
      'mainnet',
      EnvironmentEnum.production
    )
    expect(deployments.LiFiDiamond).toBeString()
  })

  it('returns the same cached result for repeated calls (one load per run)', async () => {
    const first = await getDeployments('mainnet', EnvironmentEnum.production)
    const second = await getDeployments('mainnet', EnvironmentEnum.production)
    expect(second).toBe(first)
  })

  it('throws for a missing deployments file and does not cache the failure', async () => {
    const missingChain = 'nonexistent-network' as SupportedChain
    const loadMissing = async (): Promise<Error | undefined> => {
      try {
        await getDeployments(missingChain, EnvironmentEnum.production)
        return undefined
      } catch (error) {
        return error as Error
      }
    }

    const firstError = await loadMissing()
    expect(firstError?.message).toContain(
      'Deployments file not found for nonexistent-network'
    )
    // A failed load must not be cached, so a retry attempts the load again
    const secondError = await loadMissing()
    expect(secondError?.message).toContain(
      'Deployments file not found for nonexistent-network'
    )
  })
})

describe('getDeploymentRecord', () => {
  // The module namespace getDeployments returns repeats the file under
  // `default`; a consumer reading every entry as an address must not see it.
  it('returns only the file entries, without the module default export', async () => {
    const loaded = await getDeployments('tron', EnvironmentEnum.production)
    expect('default' in loaded).toBe(true)

    const record = await getDeploymentRecord('tron', EnvironmentEnum.production)
    expect('default' in record).toBe(false)
    expect(record['LiFiDiamond']).toBe(loaded['LiFiDiamond'])
    for (const value of Object.values(record)) expect(value).toBeString()
  })
})
