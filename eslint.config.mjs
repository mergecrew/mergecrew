import js from '@eslint/js';
import nextPlugin from '@next/eslint-plugin-next';
import reactHooks from 'eslint-plugin-react-hooks';
import tseslint from 'typescript-eslint';

// One flat config for the whole monorepo: `pnpm lint` runs `eslint .` from the
// repo root. CI fails on errors only; warnings are the backlog. Rules that
// mostly flag style in existing code are warnings on purpose so turning lint
// on in CI did not need a repo-wide rewrite. Promote them back to errors once
// the warnings are paid down. See CONTRIBUTING.md § Lint and formatting.

export default [
  {
    ignores: [
      '**/node_modules/**',
      '**/dist/**',
      '**/.next/**',
      '**/.turbo/**',
      '**/coverage/**',
      '**/*.d.ts',
      'apps/web/.next/**',
      '**/prisma/generated/**',
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    languageOptions: {
      ecmaVersion: 2022,
      sourceType: 'module',
      globals: {
        process: 'readonly',
        Buffer: 'readonly',
        console: 'readonly',
        setTimeout: 'readonly',
        clearTimeout: 'readonly',
        setInterval: 'readonly',
        clearInterval: 'readonly',
        URL: 'readonly',
        URLSearchParams: 'readonly',
        fetch: 'readonly',
        crypto: 'readonly',
        AbortController: 'readonly',
        AbortSignal: 'readonly',
      },
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/no-unused-vars': [
        'warn',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/no-empty-object-type': 'off',
      // Style-level findings in existing code: report, don't block.
      'no-empty': ['warn', { allowEmptyCatch: true }],
      'no-useless-assignment': 'warn',
      'preserve-caught-error': 'warn',
      'prefer-const': 'warn',
    },
  },
  // CommonJS config files (jest.config.cjs and friends).
  {
    files: ['**/*.cjs'],
    languageOptions: {
      sourceType: 'commonjs',
      globals: {
        module: 'writable',
        exports: 'writable',
        require: 'readonly',
        __dirname: 'readonly',
        __filename: 'readonly',
      },
    },
    // `require` is how a CommonJS file imports.
    rules: { '@typescript-eslint/no-require-imports': 'off' },
  },
  // Web app: React hooks + Next.js rules (replaces the removed `next lint`).
  {
    files: ['apps/web/**/*.{ts,tsx,js,jsx,mjs}'],
    plugins: {
      'react-hooks': reactHooks,
      '@next/next': nextPlugin,
    },
    settings: {
      next: { rootDir: 'apps/web/' },
    },
    rules: {
      ...reactHooks.configs.flat.recommended.rules,
      ...nextPlugin.configs['core-web-vitals'].rules,
      // React Compiler diagnostics (new in eslint-plugin-react-hooks 7):
      // useful signal, but the app predates them. Warn until they're fixed.
      'react-hooks/static-components': 'warn',
      'react-hooks/use-memo': 'warn',
      'react-hooks/preserve-manual-memoization': 'warn',
      'react-hooks/immutability': 'warn',
      'react-hooks/globals': 'warn',
      'react-hooks/refs': 'warn',
      'react-hooks/set-state-in-effect': 'warn',
      'react-hooks/error-boundaries': 'warn',
      'react-hooks/purity': 'warn',
      'react-hooks/set-state-in-render': 'warn',
      'react-hooks/config': 'warn',
      'react-hooks/gating': 'warn',
    },
  },
  // Raw-SQL chokepoint (#582 / #554 T-9). The runner's Prisma client
  // runs as a role that bypasses RLS; any `$queryRaw` / `$executeRaw`
  // call with user-controlled input is a cross-tenant-read foot-gun.
  // Confine these APIs to `packages/db/**`, where the helpers
  // `withTenant` + `withTenantTx` make sure the org-id is bound before
  // any raw SQL runs.
  //
  // Allowlist: extend `files` below — never add a project-wide ignore
  // for this rule. The architecture doc tracks the safe-list:
  // docs/02-architecture/11-security.md § Raw SQL allowlist.
  {
    files: ['**/*.{ts,tsx,mts,cts,js,mjs,cjs}'],
    ignores: [
      'packages/db/**',
      // Test fixtures intentionally violate the rule to assert it fires.
      '**/test/fixtures/raw-sql-violation/**',
    ],
    rules: {
      'no-restricted-syntax': [
        'error',
        {
          selector: 'MemberExpression[property.name=/^\\$(queryRaw|executeRaw)/]',
          message:
            'Raw Prisma SQL ($queryRaw, $executeRaw, $queryRawUnsafe, $executeRawUnsafe) is confined to packages/db/** so the cross-tenant-read gate via withTenant() holds. See docs/02-architecture/11-security.md § Raw SQL allowlist.',
        },
      ],
    },
  },
];
