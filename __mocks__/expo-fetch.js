// The native transport is exercised with global fetch/mocks in Node tests.
module.exports = { fetch: (...args) => globalThis.fetch(...args) };
