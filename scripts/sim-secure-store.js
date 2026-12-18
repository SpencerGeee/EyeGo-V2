// Simulator test builds only (EXPO_PUBLIC_SIMULATOR_BUILD=1, see metro.config.js).
// They are unsigned, so iOS gives them no Keychain and every relaunch signed the
// user out. Same calls, kept in AsyncStorage. Never in a phone build.
import AsyncStorage from '@react-native-async-storage/async-storage';

const key = (k) => `sim-secure-store:${k}`;
export const getItemAsync = (k) => AsyncStorage.getItem(key(k));
export const setItemAsync = (k, v) => AsyncStorage.setItem(key(k), v);
export const deleteItemAsync = (k) => AsyncStorage.removeItem(key(k));
