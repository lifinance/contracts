/**
 * Tests for the viem ABI generator: which forge artifacts it publishes, how it names
 * their exports (fixed aliases, failing on a new collision), and the modules it writes.
 * Artifacts are fixtures in a temporary `out/` directory.
 */
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from 'fs'
import { tmpdir } from 'os'
import { join } from 'path'

import {
  afterEach,
  beforeEach,
  describe,
  expect,
  it,
  // eslint-disable-next-line import/no-unresolved
} from 'bun:test'

import { freshChildEnv } from '../script/deploy/safe/spawn-env'

import {
  assignExportNames,
  collectArtifacts,
  generateViemAbis,
  type IAbiArtifact,
} from './generateViemAbis'

const GENERATOR = join(import.meta.dir, 'generateViemAbis.ts')

/** 90 seconds: a cold Node start under the tsx loader, well short of a hang. */
const CLI_TIMEOUT_MS = 90_000

const runCli = (): { exitCode: number; output: string } => {
  const result = Bun.spawnSync(
    ['node', '--import', import.meta.resolve('tsx'), GENERATOR],
    {
      cwd: root,
      // `bun test` sets NODE_ENV=test, under which consola drops the success line.
      env: freshChildEnv({ NODE_ENV: 'development' }),
      stdout: 'pipe',
      stderr: 'pipe',
      timeout: CLI_TIMEOUT_MS,
    }
  )
  return {
    exitCode: result.exitCode ?? -1,
    output: `${result.stdout.toString()}${result.stderr.toString()}`,
  }
}

const FN_ABI = [
  {
    type: 'function',
    name: 'owner',
    inputs: [],
    outputs: [{ name: '', type: 'address', internalType: 'address' }],
    stateMutability: 'view',
  },
]

let root: string
let outDir: string

const writeArtifact = (path: string, content: unknown): void => {
  const file = join(outDir, path)
  mkdirSync(join(file, '..'), { recursive: true })
  writeFileSync(
    file,
    typeof content === 'string' ? content : JSON.stringify(content)
  )
}

const artifact = (path: string): IAbiArtifact => ({
  path,
  contractName: path.split('/').at(-1)?.replace('.json', '') ?? '',
  abi: FN_ABI,
})

const expectThrow = (fn: () => unknown, match: RegExp): void => {
  expect(fn).toThrow(match)
}

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'viem-abis-'))
  outDir = join(root, 'out')
  mkdirSync(outDir)
})

afterEach(() => {
  rmSync(root, { recursive: true, force: true })
})

describe('collectArtifacts', () => {
  it('reads the artifacts typechain reads and skips empty ABIs', () => {
    writeArtifact('Owned.sol/Owned.json', { abi: FN_ABI })
    writeArtifact('Owned.sol/OwnedLib.json', { abi: [] })
    writeArtifact('Owned.t.sol/OwnedTest.json', { abi: FN_ABI })
    writeArtifact('ERC20/ERC20.sol/ERC20.json', { abi: FN_ABI })
    writeArtifact('build-info/abc.json', { abi: FN_ABI })
    writeArtifact('Owned.sol/notes.txt', 'not an artifact')

    expect(collectArtifacts(outDir)).toEqual([
      { path: 'Owned.sol/Owned.json', contractName: 'Owned', abi: FN_ABI },
    ])
  })

  it('sorts artifacts by path', () => {
    writeArtifact('B.sol/B.json', { abi: FN_ABI })
    writeArtifact('A.sol/Z.json', { abi: FN_ABI })
    writeArtifact('A.sol/A.json', { abi: FN_ABI })

    expect(collectArtifacts(outDir).map((a) => a.path)).toEqual([
      'A.sol/A.json',
      'A.sol/Z.json',
      'B.sol/B.json',
    ])
  })

  it('returns nothing for an empty out directory', () => {
    expect(collectArtifacts(outDir)).toEqual([])
  })

  it('fails when the out directory is missing', () => {
    expectThrow(
      () => collectArtifacts(join(root, 'missing')),
      /Run `bun typechain` first/
    )
  })

  it('fails on an artifact that is not JSON', () => {
    writeArtifact('Bad.sol/Bad.json', '{ not json')
    expectThrow(
      () => collectArtifacts(outDir),
      /Cannot parse forge artifact .*Bad\.json/
    )
  })

  it('fails on an artifact without an abi array', () => {
    writeArtifact('Bad.sol/Bad.json', { bytecode: '0x' })
    expectThrow(() => collectArtifacts(outDir), /Bad\.json has no `abi` array/)
  })

  it('fails on an artifact that is JSON null', () => {
    writeArtifact('Bad.sol/Bad.json', 'null')
    expectThrow(() => collectArtifacts(outDir), /Bad\.json has no `abi` array/)
  })
})

describe('assignExportNames', () => {
  it('names a unique contract after itself', () => {
    expect(assignExportNames([artifact('Owned.sol/Owned.json')], {})).toEqual([
      { exportName: 'OwnedAbi', abi: FN_ABI },
    ])
  })

  it('uses the fixed aliases for the colliding IPool artifacts', () => {
    const names = assignExportNames([
      artifact('LiFiDEXAggregator.sol/IPool.json'),
      artifact('ReceiverStargateV2.sol/IPool.json'),
    ]).map((e) => e.exportName)

    expect(names).toEqual([
      'LiFiDEXAggregator_IPoolAbi',
      'ReceiverStargateV2_IPoolAbi',
    ])
  })

  it('keeps an alias after the collision is gone', () => {
    const names = assignExportNames([
      artifact('ReceiverStargateV2.sol/IPool.json'),
    ])
    expect(names.map((e) => e.exportName)).toEqual([
      'ReceiverStargateV2_IPoolAbi',
    ])
  })

  it('fails on a new collision instead of renaming an existing export', () => {
    expectThrow(
      () =>
        assignExportNames([
          artifact('LiFiDEXAggregator.sol/IPool.json'),
          artifact('NewFacet.sol/IPool.json'),
          artifact('ReceiverStargateV2.sol/IPool.json'),
        ]),
      /IPool is in more than one artifact .* NewFacet\.sol\/IPool\.json has no alias/
    )
  })

  it('fails when an alias clashes with another export', () => {
    expectThrow(
      () =>
        assignExportNames(
          [artifact('A.sol/A.json'), artifact('B.sol/B.json')],
          {
            'B.sol/B.json': 'A',
          }
        ),
      /Export AAbi would share a file name with the export from A\.sol\/A\.json/
    )
  })

  it('fails on export names that differ only in case', () => {
    expectThrow(
      () =>
        assignExportNames(
          [artifact('A.sol/ERC20.json'), artifact('B.sol/Erc20.json')],
          {}
        ),
      /Export Erc20Abi would share a file name .* Give B\.sol\/Erc20\.json a different alias/
    )
  })

  it('keeps a published name when the collision is resolved as the error says', () => {
    const names = assignExportNames(
      [artifact('Old.sol/Pool.json'), artifact('New.sol/Pool.json')],
      { 'Old.sol/Pool.json': 'Pool', 'New.sol/Pool.json': 'New_Pool' }
    ).map((e) => e.exportName)

    expect(names).toEqual(['PoolAbi', 'New_PoolAbi'])
  })
})

describe('generateViemAbis', () => {
  it('writes one as-const module per artifact and an index', async () => {
    writeArtifact('Owned.sol/Owned.json', { abi: FN_ABI })
    writeArtifact('LiFiDEXAggregator.sol/IPool.json', { abi: FN_ABI })
    const abisDir = join(root, 'abis')

    expect(generateViemAbis(outDir, abisDir)).toBe(2)
    expect(readdirSync(abisDir).sort()).toEqual([
      'LiFiDEXAggregator_IPoolAbi.ts',
      'OwnedAbi.ts',
      'index.ts',
    ])
    expect(readFileSync(join(abisDir, 'index.ts'), 'utf8')).toBe(
      "export { LiFiDEXAggregator_IPoolAbi } from './LiFiDEXAggregator_IPoolAbi'\n" +
        "export { OwnedAbi } from './OwnedAbi'\n"
    )

    const source = readFileSync(join(abisDir, 'OwnedAbi.ts'), 'utf8')
    expect(source).toStartWith('export const OwnedAbi = [')
    expect(source).toEndWith('] as const\n')

    const module = (await import(join(abisDir, 'OwnedAbi.ts'))) as Record<
      string,
      unknown
    >
    expect(module['OwnedAbi']).toEqual(FN_ABI)
  })

  it('removes modules left from an earlier run', () => {
    const abisDir = join(root, 'abis')
    mkdirSync(abisDir)
    writeFileSync(
      join(abisDir, 'GoneAbi.ts'),
      'export const GoneAbi = [] as const\n'
    )
    writeArtifact('Owned.sol/Owned.json', { abi: FN_ABI })

    generateViemAbis(outDir, abisDir)

    expect(existsSync(join(abisDir, 'GoneAbi.ts'))).toBe(false)
  })

  it('leaves the abis directory untouched when naming fails', () => {
    const abisDir = join(root, 'abis')
    mkdirSync(abisDir)
    writeFileSync(join(abisDir, 'OwnedAbi.ts'), 'previous\n')
    writeArtifact('A.sol/Dup.json', { abi: FN_ABI })
    writeArtifact('B.sol/Dup.json', { abi: FN_ABI })

    expectThrow(
      () => generateViemAbis(outDir, abisDir),
      /Dup is in more than one artifact/
    )
    expect(readFileSync(join(abisDir, 'OwnedAbi.ts'), 'utf8')).toBe(
      'previous\n'
    )
  })
})

describe('CLI', () => {
  it(
    'writes abis/ from out/ in the working directory',
    () => {
      writeArtifact('Owned.sol/Owned.json', { abi: FN_ABI })

      const { exitCode, output } = runCli()

      expect(exitCode).toBe(0)
      expect(output).toContain('Wrote 1 ABI modules')
      expect(readdirSync(join(root, 'abis')).sort()).toEqual([
        'OwnedAbi.ts',
        'index.ts',
      ])
    },
    CLI_TIMEOUT_MS
  )

  it(
    'exits 1 with the reason when generation fails',
    () => {
      writeArtifact('A.sol/Dup.json', { abi: FN_ABI })
      writeArtifact('B.sol/Dup.json', { abi: FN_ABI })

      const { exitCode, output } = runCli()

      expect(exitCode).toBe(1)
      expect(output).toContain('Dup is in more than one artifact')
      expect(existsSync(join(root, 'abis'))).toBe(false)
    },
    CLI_TIMEOUT_MS
  )
})
