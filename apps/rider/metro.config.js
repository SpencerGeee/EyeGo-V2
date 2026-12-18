const { getDefaultConfig } = require('expo/metro-config');
const { withNativeWind } = require('nativewind/metro');
const path = require('path');

const projectRoot = __dirname;
const workspaceRoot = path.resolve(projectRoot, '../..');

const config = getDefaultConfig(projectRoot);

// Monorepo: watch all packages
config.watchFolders = [workspaceRoot];

// Monorepo: resolve modules from both node_modules locations
config.resolver.nodeModulesPaths = [
  path.resolve(projectRoot, 'node_modules'),
  path.resolve(workspaceRoot, 'node_modules'),
];

// Ensure workspace root node_modules are always checked
config.resolver.disableHierarchicalLookup = false;

// Unsigned simulator test builds have no Keychain (scripts/sim-secure-store.js).
if (process.env.EXPO_PUBLIC_SIMULATOR_BUILD === '1') {
  config.resolver.resolveRequest = (context, name, platform) =>
    name === 'expo-secure-store'
      ? { type: 'sourceFile', filePath: path.join(workspaceRoot, 'scripts/sim-secure-store.js') }
      : context.resolveRequest(context, name, platform);
}

module.exports = withNativeWind(config, { input: './global.css' });
