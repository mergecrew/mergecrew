/**
 * Jest (CommonJS) transform for ESM-only packages under node_modules
 * (NestJS 12+). ts-jest rewrites their `import`/`export` to `require`;
 * `import.meta.url` has no CommonJS form, so it is replaced with the
 * file's own URL first. The runtime build loads these packages natively.
 */
const { TsJestTransformer } = require('ts-jest');

const IMPORT_META_URL = /\bimport\.meta\.url\b/g;
const FILE_URL = "require('node:url').pathToFileURL(__filename).href";

class EsmPackageTransformer extends TsJestTransformer {
  constructor() {
    super({
      tsconfig: { allowJs: true, module: 'commonjs', target: 'es2022' },
      isolatedModules: true,
    });
  }

  process(source, filePath, options) {
    return super.process(source.replace(IMPORT_META_URL, FILE_URL), filePath, options);
  }

  async processAsync(source, filePath, options) {
    return super.processAsync(source.replace(IMPORT_META_URL, FILE_URL), filePath, options);
  }

  getCacheKey(source, filePath, options) {
    return super.getCacheKey(source.replace(IMPORT_META_URL, FILE_URL), filePath, options);
  }
}

module.exports = { createTransformer: () => new EsmPackageTransformer() };
