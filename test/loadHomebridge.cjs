// Jest 29 cannot require ESM from CommonJS. Use Node's loader for the real
// Homebridge/HAP pair, keeping the same class identities across both packages.
if (process.features.require_module) {
  const load = process.getBuiltinModule('module').createRequire(__filename);
  jest.doMock('@homebridge/hap-nodejs', () => load('@homebridge/hap-nodejs'));
  jest.doMock('homebridge', () => load('homebridge'));
}
