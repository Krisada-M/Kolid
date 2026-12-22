import { findUser } from '../index.mjs';

/** Unknown users must be refused with this exact error; support tooling matches on it. */
export function assertPro(id) {
  const user = findUser(id);
  if (user.plan !== 'pro') throw new Error('upgrade required');
  return user;
}

export function describeAccess(id) {
  try {
    assertPro(id);
    return 'granted';
  } catch (error) {
    return error.message;
  }
}
