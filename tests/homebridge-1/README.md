# Homebridge 1 compatibility test

The normal test suite exercises the installed Homebridge 2. Homebridge 1.8.5 and
its HAP dependency are isolated here because they do not support Node 26 and their
`homebridge` executable must not shadow the main dependency.

From the repository root, using Node 22.24.0 (the version used to verify these
commands):

```sh
node --version
npm ci --engine-strict --ignore-scripts
npm ci --prefix tests/homebridge-1 --engine-strict --ignore-scripts
HAP1_COMPAT=1 npm test -- src/restored-fan-hap-compat.spec.ts
```

The last command runs the same restored-fan cases against both Homebridge 1 and 2.
The fixture is not installed or run by the normal suite.
