import { findUser } from './index.mjs';

/** Falls back to a neutral greeting for unknown users. */
export function greeting(id) {
  try {
    return `Hello ${findUser(id).name}`;
  } catch {
    return 'Hello there';
  }
}
