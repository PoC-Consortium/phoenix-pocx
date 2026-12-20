// Karma configuration for the regtest integration suite
// (`npm run test:integration`). The unit suite keeps the Angular CLI's
// built-in Karma config; this one adds what talking to a live node needs:
//
// - a same-origin proxy to the regtest node (bitcoind sends no CORS headers);
// - the stack's endpoints and credentials, handed to the browser through
//   `__karma__.config.regtest`;
// - fixed spec order and long timeouts (specs share one chain).
//
// The endpoints come from the environment that `regtest/regtest.py run` sets.

const rpcUrl = process.env.BTCX_REGTEST_RPC_URL;
if (!rpcUrl) {
  throw new Error(
    'BTCX_REGTEST_RPC_URL is not set. Run the suite through the kit: ' +
      'python regtest/regtest.py run -- npx ng run web-wallet:test-integration'
  );
}

module.exports = function (config) {
  config.set({
    basePath: '',
    frameworks: ['jasmine', '@angular-devkit/build-angular'],
    plugins: [
      require('karma-jasmine'),
      require('karma-chrome-launcher'),
      require('@angular-devkit/build-angular/plugins/karma'),
    ],
    client: {
      jasmine: { random: false, timeoutInterval: 120000 },
      clearContext: false,
      regtest: {
        rpcProxy: '/regtest-rpc',
        rpcUser: process.env.BTCX_REGTEST_RPC_USER,
        rpcPassword: process.env.BTCX_REGTEST_RPC_PASSWORD,
        minerWallet: process.env.BTCX_REGTEST_MINER_WALLET,
        minerAddress: process.env.BTCX_REGTEST_MINER_ADDRESS,
        // Server-side path of the node's data directory (for backupwallet).
        dataDir: process.env.BTCX_REGTEST_DATADIR,
        // The second, still-syncing node (`regtest.py run --peer`).
        peerRpcProxy: '/regtest-peer-rpc',
        peerRpcUser: process.env.BTCX_REGTEST_PEER_RPC_USER,
        peerRpcPassword: process.env.BTCX_REGTEST_PEER_RPC_PASSWORD,
      },
    },
    proxies: {
      '/regtest-rpc': rpcUrl,
      ...(process.env.BTCX_REGTEST_PEER_RPC_URL
        ? { '/regtest-peer-rpc': process.env.BTCX_REGTEST_PEER_RPC_URL }
        : {}),
    },
    reporters: ['progress'],
    browsers: ['ChromeHeadless'],
    browserNoActivityTimeout: 600000,
    browserDisconnectTimeout: 60000,
    captureTimeout: 180000,
    singleRun: true,
    restartOnFileChange: false,
  });
};
