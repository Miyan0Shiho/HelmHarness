const MIN_MAJOR = 22;
const MIN_MINOR = 18;
const [major = 0, minor = 0] = process.versions.node.split('.').map(Number);

if (major < MIN_MAJOR || (major === MIN_MAJOR && minor < MIN_MINOR)) {
  process.stderr.write(
    `HelmHarness requires Node >=${MIN_MAJOR}.${MIN_MINOR}.0 (LTS 22/24 or newer with native TypeScript support); current ${process.versions.node}.\n`,
  );
  process.exitCode = 1;
}
