const { getDefaultConfig, mergeConfig } = require("@react-native/metro-config");

/**
 * Metro configuration for the Supernote Manual plugin.
 * CI=1 disables Watchman so one-shot production bundles never start a watcher.
 *
 * @type {import('@react-native/metro-config').MetroConfig}
 */
const config = {
  resolver: {
    useWatchman: !process.env.CI,
  },
};

module.exports = mergeConfig(getDefaultConfig(__dirname), config);
