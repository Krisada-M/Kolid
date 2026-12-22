const users = new Map([['1', { id: '1', name: 'Ada', plan: 'pro' }]]);

export function findUser(id) {
  const user = users.get(id);
  if (user === undefined) throw new Error('unknown user');
  return user;
}
