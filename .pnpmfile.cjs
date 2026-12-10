// TypeDoc needs the TypeScript 6 compiler API; the project itself uses TypeScript 7.
// pnpm fills typedoc's `typescript` peer from the root (TypeScript 7), and an override
// only rewrites the peer range, so turn the peer into typedoc's own TS 6 dependency.
module.exports = {
  hooks: {
    readPackage(pkg) {
      if (pkg.name === 'typedoc') {
        delete pkg.peerDependencies?.typescript;
        pkg.dependencies = { ...pkg.dependencies, typescript: '6.0.2' };
      }
      return pkg;
    },
  },
};
