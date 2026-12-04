import { expect, test, vi } from 'vite-plus/test';
import { createClient } from '../client.ts';
import { defer } from '../defer.ts';
import { clientRoot, clientValueRoot } from '../root.ts';
import type { ViewSelection } from '../types.ts';
import { view } from '../view.ts';

test('shared request dependencies follow relationship changes and independent subscriptions', async () => {
  type User = { __typename: 'User'; friend: User | null; id: string; name: string };
  const selected = view<User>()({ friend: { name: true }, name: true });
  const client = createClient({
    roots: { user: clientRoot<User, 'User'>('User') },
    types: [{ fields: { friend: { type: 'User' } }, type: 'User' }],
  });
  client.write(
    'User',
    { friend: { id: '2', name: 'Two' }, id: '1', name: 'One' },
    new Set(['name', 'friend.name']),
  );
  const make = () => client.observeRequestResult({ user: { id: '1', view: selected } });
  const first = make();
  const second = make();
  const listener = vi.fn();
  const stopFirst = first.subscribe(listener);
  const stopSecond = second.subscribe(listener);
  client.write('User', { id: '2', name: 'Updated' }, new Set(['name']));
  await Promise.resolve();
  expect(listener).toHaveBeenCalledTimes(2);
  stopFirst();
  client.write('User', { friend: { id: '3', name: 'Three' }, id: '1' }, new Set(['friend.name']));
  // Subscribe before the pending dependency refresh; the new child must be observed.
  const thirdListener = vi.fn();
  const stopThird = make().subscribe(thirdListener);
  await Promise.resolve();
  listener.mockClear();
  thirdListener.mockClear();
  client.write('User', { id: '2', name: 'Detached' }, new Set(['name']));
  await Promise.resolve();
  expect(listener).not.toHaveBeenCalled();
  client.write('User', { id: '3', name: 'Attached' }, new Set(['name']));
  await Promise.resolve();
  expect(listener).toHaveBeenCalledTimes(1);
  expect(thirdListener).toHaveBeenCalledTimes(1);
  stopSecond();
  stopThird();
  const finalListener = vi.fn();
  const stopFinal = make().subscribe(finalListener);
  stopSecond(); // Disposing an old subscription again must not remove the new group.
  client.deleteRecord('User', '3');
  await Promise.resolve();
  expect(finalListener).toHaveBeenCalledTimes(1);
  stopFinal();
});

function setupFriendRequest() {
  type User = { __typename: 'User'; friend: User | null; id: string; name: string };
  const selected = view<User>()({ friend: { name: true }, name: true });
  const client = createClient({
    roots: { user: clientRoot<User, 'User'>('User') },
    types: [{ fields: { friend: { type: 'User' } }, type: 'User' }],
  });
  client.write(
    'User',
    { friend: { id: '2', name: 'Two' }, id: '1', name: 'One' },
    new Set(['friend.name', 'name']),
  );
  const observe = () =>
    client.observeRequest({ user: { id: '1', view: selected } }, { mode: 'cache-only' });
  return { client, observe, selected };
}

test('reuses observed request coverage across scalar writes and still reads the updated value', async () => {
  const { client, observe, selected } = setupFriendRequest();
  const observer = observe();
  const stop = observer.subscribe(() => {});
  const coverage = vi.spyOn(client.store, 'hasCoverage');
  expect(observer.getSnapshot().status).toBe('ready');
  expect(coverage).toHaveBeenCalledWith('User:2', 'name');
  coverage.mockClear();

  client.write('User', { id: '1', name: 'Updated' }, new Set(['name']));
  await Promise.resolve();
  const snapshot = observer.getSnapshot();
  expect(snapshot.status).toBe('ready');
  expect(coverage).not.toHaveBeenCalledWith('User:2', 'name');
  expect((await client.readView(selected, snapshot.data!.user)).data).toMatchObject({
    friend: { name: 'Two' },
    name: 'Updated',
  });
  stop();
});

test.each(['first', 'last'])(
  'a mixed write batch invalidates readiness when the scalar is written %s',
  async (order) => {
    const { client, observe, selected } = setupFriendRequest();
    const observer = observe();
    const listener = vi.fn();
    const stop = observer.subscribe(listener);
    expect(observer.getSnapshot().status).toBe('ready');
    const replaceFriend = () =>
      client.write('User', { friend: { id: '3' }, id: '1' }, new Set(['friend.id']));
    const rename = () => client.write('User', { id: '1', name: 'Renamed' }, new Set(['name']));

    client.store.transaction(() => {
      if (order === 'first') {
        rename();
        replaceFriend();
      } else {
        replaceFriend();
        rename();
      }
    });
    expect(observer.getSnapshot().status).toBe('missing');
    await Promise.resolve();
    expect(observer.getSnapshot().status).toBe('missing');

    listener.mockClear();
    client.write('User', { id: '3', name: 'Three' }, new Set(['name']));
    await Promise.resolve();
    expect(listener).toHaveBeenCalledOnce();
    const snapshot = observer.getSnapshot();
    expect(snapshot.status).toBe('ready');
    expect((await client.readView(selected, snapshot.data!.user)).data).toMatchObject({
      friend: { name: 'Three' },
      name: 'Renamed',
    });
    stop();
  },
);

test('node-list coverage follows missing records, replacement hydration and the last unsubscribe', async () => {
  const { client, selected } = setupFriendRequest();
  const request = { user: { ids: ['1', '3'], view: selected } };
  const observe = () => client.observeRequest(request, { mode: 'cache-only' });
  const observer = observe();
  const listener = vi.fn();
  const stop = observer.subscribe(listener);
  const coverage = vi.spyOn(client.store, 'hasCoverage');
  expect(observer.getSnapshot().status).toBe('missing');
  expect(coverage).toHaveBeenCalledWith('User:2', 'name');
  coverage.mockClear();

  client.write('User', { id: '1', name: 'Renamed' }, new Set(['name']));
  await Promise.resolve();
  expect(observer.getSnapshot().status).toBe('missing');
  expect(coverage).not.toHaveBeenCalledWith('User:2', 'name');

  const partial = client.dehydrate();
  client.write('User', { friend: null, id: '3', name: 'Three' }, new Set(['friend', 'name']));
  await Promise.resolve();
  expect(observer.getSnapshot().status).toBe('ready');
  const complete = client.dehydrate();
  client.hydrate(partial, { merge: 'replace' });
  expect(observer.getSnapshot().status).toBe('missing');
  client.hydrate(complete, { merge: 'replace' });
  expect(observer.getSnapshot().status).toBe('ready');
  await Promise.resolve();

  stop();
  listener.mockClear();
  client.deleteRecord('User', '3');
  await Promise.resolve();
  expect(listener).not.toHaveBeenCalled();
  const next = observe();
  const stopNext = next.subscribe(() => {});
  expect(next.getSnapshot().status).toBe('missing');
  stopNext();
});

test('a nullable scalar stays covered while a new relationship can be incomplete', async () => {
  const { client, observe } = setupFriendRequest();
  const observer = observe();
  const stop = observer.subscribe(() => {});
  expect(observer.getSnapshot().status).toBe('ready');

  const coverage = vi.spyOn(client.store, 'hasCoverage');
  for (const name of [null, 'Updated']) {
    client.write('User', { id: '1', name }, new Set(['name']));
    await Promise.resolve();
    expect(observer.getSnapshot().status).toBe('ready');
    expect(coverage).not.toHaveBeenCalledWith('User:2', 'name');
  }
  client.write('User', { friend: null, id: '1' }, new Set(['friend']));
  await Promise.resolve();
  expect(observer.getSnapshot().status).toBe('ready');
  client.write('User', { friend: { id: '3' }, id: '1' }, new Set(['friend.id']));
  await Promise.resolve();
  expect(observer.getSnapshot().status).toBe('missing');
  stop();
});

test('a partially covered relationship switches between null and its stored field coverage', () => {
  const { client, observe } = setupFriendRequest();
  // A lower-level merge can store an unnormalized value without expanding the coverage mask.
  client.store.merge('User:1', { friend: null }, ['friend.id'], ['friend']);
  const observer = observe();
  const stop = observer.subscribe(() => {});
  expect(observer.getSnapshot().status).toBe('ready');
  for (const value of ['2', undefined, { id: '2' }]) {
    client.store.merge('User:1', { friend: value }, []);
    expect(observer.getSnapshot().status).toBe('missing');
    client.store.merge('User:1', { friend: null }, []);
    expect(observer.getSnapshot().status).toBe('ready');
  }
  stop();
});

test('rollback restores request completeness after an optimistic relationship and scalar edit', async () => {
  const { client, observe, selected } = setupFriendRequest();
  const observer = observe();
  const stop = observer.subscribe(() => {});
  expect(observer.getSnapshot().status).toBe('ready');
  const rollback = client.store.optimisticUpdate(() => {
    client.write('User', { friend: { id: '3' }, id: '1' }, new Set(['friend.id']));
  });
  await Promise.resolve();
  expect(observer.getSnapshot().status).toBe('missing');
  client.write('User', { id: '1', name: 'Confirmed' }, new Set(['name']));
  await Promise.resolve();
  expect(observer.getSnapshot().status).toBe('missing');

  rollback();
  await Promise.resolve();
  const snapshot = observer.getSnapshot();
  expect(snapshot.status).toBe('ready');
  expect((await client.readView(selected, snapshot.data!.user)).data).toMatchObject({
    friend: { name: 'Two' },
    name: 'Confirmed',
  });
  stop();
});

test('an observed request stays ready through GC and follows later relationship edits', async () => {
  const { client, observe } = setupFriendRequest();
  const observer = observe();
  const stop = observer.subscribe(() => {});
  expect(observer.getSnapshot().status).toBe('ready');
  client.write('User', { id: '3', name: 'Orphan' }, new Set(['name']));
  client.gc();
  expect(client.store.read('User:3')).toBeUndefined();
  expect(observer.getSnapshot().status).toBe('ready');
  client.write('User', { friend: { id: '3' }, id: '1' }, new Set(['friend.id']));
  await Promise.resolve();
  expect(observer.getSnapshot().status).toBe('missing');
  client.write('User', { id: '3', name: 'Restored' }, new Set(['name']));
  await Promise.resolve();
  expect(observer.getSnapshot().status).toBe('ready');
  stop();
});

test('publishes new value-query results by identity without inspecting their properties', async () => {
  const propertyRead = vi.fn(() => 'same');
  const value = () => Object.defineProperty({}, 'content', { enumerable: true, get: propertyRead });
  const first = value();
  const second = value();
  const fetchQuery = vi.fn().mockResolvedValueOnce(first).mockResolvedValueOnce(second);
  const client = createClient({
    roots: { value: clientValueRoot<object>() },
    transport: { fetchById: vi.fn(), fetchQuery },
    types: [],
  });
  const request = { value: { value: true as const } };
  await client.request(request);
  const observer = client.observeRequest(request);
  const initial = observer.getSnapshot();
  expect(initial.data?.value).toBe(first);
  await client.request(request, { mode: 'network-only' });
  const updated = observer.getSnapshot();
  expect(propertyRead).not.toHaveBeenCalled();
  expect(updated.data?.value).toBe(second);
  expect(updated).not.toBe(initial);
  expect(observer.getSnapshot()).toBe(updated);
});

test('keeps opaque cyclic values intact in cache-only snapshots', async () => {
  type Cycle = { self?: Cycle };
  const value: Cycle = {};
  value.self = value;
  const client = createClient({
    roots: { value: clientValueRoot<object>() },
    transport: { fetchById: vi.fn(), fetchQuery: async () => value },
    types: [],
  });
  const request = { value: { value: true as const } };
  await client.request(request);
  const observer = client.observeRequest(request, { mode: 'cache-only' });
  const snapshot = observer.getSnapshot();
  expect(snapshot.data?.value).toBe(value);
  expect(observer.getSnapshot()).toBe(snapshot);
});

test('cache-only requests resolve deferred fields without fetching missing data', async () => {
  type User = { __typename: 'User'; friend: User; id: string; name: string };
  const Friend = view<User>()({ name: true });
  const UserView = view<User>()({ friend: defer(Friend), id: true });
  const fetchById = vi.fn(async () => [{ friend: { id: '2', name: 'Ada' }, id: '1' }]);
  const client = createClient({
    roots: { user: clientRoot<User, 'User'>('User') },
    transport: { fetchById },
    types: [{ fields: { friend: { type: 'User' } }, type: 'User' }],
  });
  client.write('User', { id: '1' }, new Set(['id']));
  const observer = client.observeRequest(
    { user: { id: '1', view: UserView } },
    { mode: 'cache-only' },
  );
  const user = observer.getSnapshot().data!.user;
  const { friend } = (
    await client.readView<User, ViewSelection<typeof UserView>, typeof UserView>(UserView, user)
  ).data;

  await expect(Promise.resolve().then(() => client.readDeferred(friend))).rejects.toThrow(
    'Cache-only view is missing selected fields',
  );
  expect(fetchById).not.toHaveBeenCalled();

  client.write('User', { friend: { id: '2', name: 'Ada' }, id: '1' }, new Set(['friend.name']));
  expect((await client.readDeferred(friend)).data).toMatchObject({ id: '2' });
  expect(fetchById).not.toHaveBeenCalled();
});

test('reuses request containers and only replaces the connection whose list changes', async () => {
  type User = { __typename: 'User'; id: string; name: string };
  const UserView = view<User>()({ id: true, name: true });
  const connection = { items: { node: UserView }, pagination: { hasNext: true as const } };
  const roots = {
    users: clientRoot<Array<User>, 'User'>('User'),
    viewer: clientRoot<User, 'User'>('User'),
  };
  const client = createClient<[typeof roots, Record<never, never>]>({
    roots,
    transport: {
      fetchById: async (_type, ids) => ids.map((id) => ({ id, name: 'Ada' })),
      fetchList: async () => ({
        items: [{ cursor: 'one', node: { id: '1', name: 'Ada' } }],
        pagination: { hasNext: false, hasPrevious: false },
      }),
    },
    types: [{ type: 'User' }],
  });
  const request = { users: { list: connection }, viewer: { ids: ['1'], view: UserView } };
  const first = await client.request(request);
  expect(await client.request(request)).toBe(first);
  for (const mode of ['cache-first', 'cache-only'] as const) {
    const observer = client.observeRequest(request, { mode });
    const listener = vi.fn();
    const unsubscribe = observer.subscribe(listener);
    await vi.waitFor(() => expect(observer.getSnapshot().isFetching).toBe(false));
    const snapshot = observer.getSnapshot();
    expect(observer.getSnapshot()).toBe(snapshot);
    listener.mockClear();
    client.write('User', { id: 'unrelated', name: 'Other' }, new Set(['id', 'name']));
    await Promise.resolve();
    expect(observer.getSnapshot()).toBe(snapshot);
    expect(listener).not.toHaveBeenCalled();
    const list = client.store.getListState('users')!;
    client.store.setList('users', {
      ...list,
      pagination: { hasPrevious: false, ...list.pagination, hasNext: !list.pagination?.hasNext },
    });
    await Promise.resolve();
    const updated = observer.getSnapshot();
    expect(updated.data?.users).not.toBe(snapshot.data?.users);
    expect(updated.data?.viewer).toBe(snapshot.data?.viewer);
    expect(observer.getSnapshot()).toBe(updated);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
  }
});

test('does not recheck unrelated request observers after an entity write', async () => {
  type User = { __typename: 'User'; id: string; name: string };
  const UserView = view<User>()({ id: true, name: true });
  const client = createClient({
    roots: { user: clientRoot<User, 'User'>('User') },
    transport: { fetchById: async () => [] },
    types: [{ type: 'User' }],
  });
  const observers = Array.from({ length: 300 }, (_, index) => {
    const id = String(index);
    client.write('User', { id, name: id }, new Set(['id', 'name']));
    return client.observeRequest({ user: { id, view: UserView } }, { mode: 'cache-only' });
  });
  await Promise.resolve();
  const unsubscribe = observers.map((observer) => observer.subscribe(() => {}));
  for (const observer of observers) {
    expect(observer.getSnapshot().status).toBe('ready');
  }
  const coverage = vi.spyOn(client, 'hasRequestData');
  client.write('User', { id: 'unrelated', name: 'Other' }, new Set(['id', 'name']));
  await Promise.resolve();
  expect(coverage).not.toHaveBeenCalled();
  client.write('User', { id: '0', name: 'Updated' }, new Set(['id', 'name']));
  await Promise.resolve();
  expect(coverage).toHaveBeenCalledTimes(1);
  unsubscribe.forEach((dispose) => dispose());
});

test('tracks new root-list items when they arrive before their entity fields', async () => {
  type User = { __typename: 'User'; id: string; name: string };
  const UserView = view<User>()({ id: true, name: true });
  const client = createClient({
    roots: { users: clientRoot<Array<User>, 'User'>('User') },
    transport: {
      fetchById: async () => [],
      fetchList: async () => ({
        items: [],
        pagination: { hasNext: false, hasPrevious: false },
      }),
    },
    types: [{ type: 'User' }],
  });
  const request = { users: { list: { items: { node: UserView } } } };
  await client.request(request);
  const observer = client.observeRequest(request, { mode: 'cache-only' });
  const unsubscribe = observer.subscribe(() => {});
  expect(observer.getSnapshot().status).toBe('ready');
  client.store.setList('users', {
    ids: ['User:1'],
    pagination: { hasNext: false, hasPrevious: false },
  });
  await Promise.resolve();
  expect(observer.getSnapshot().status).toBe('missing');
  client.write('User', { id: '1', name: 'Ada' }, new Set(['id', 'name']));
  await Promise.resolve();
  expect(observer.getSnapshot().status).toBe('ready');
  unsubscribe();
});

test('moves query observers to the new root entity when its result changes', async () => {
  type User = { __typename: 'User'; id: string; name: string };
  const UserView = view<User>()({ id: true, name: true });
  const fetchQuery = vi
    .fn()
    .mockResolvedValueOnce({ id: '1', name: 'First' })
    .mockResolvedValueOnce({ id: '2', name: 'Second' });
  const client = createClient({
    roots: { viewer: clientRoot<User, 'User'>('User') },
    transport: { fetchById: async () => [], fetchQuery },
    types: [{ type: 'User' }],
  });
  const request = { viewer: { view: UserView } };
  await client.request(request);
  const observer = client.observeRequest(request, { mode: 'cache-only' });
  const unsubscribe = observer.subscribe(() => {});
  expect(observer.getSnapshot().data?.viewer).toMatchObject({ id: '1' });
  await client.request(request, { mode: 'network-only' });
  await Promise.resolve();
  expect(observer.getSnapshot().data?.viewer).toMatchObject({ id: '2' });
  const coverage = vi.spyOn(client, 'hasRequestData');
  client.write('User', { id: '1', name: 'Old' }, new Set(['id', 'name']));
  await Promise.resolve();
  expect(coverage).not.toHaveBeenCalled();
  client.write('User', { id: '2', name: 'New' }, new Set(['id', 'name']));
  await Promise.resolve();
  expect(coverage).toHaveBeenCalledTimes(1);
  unsubscribe();
});

test('cached child fields satisfy parent selections and notify observers when they arrive', async () => {
  type User = { __typename: 'User'; friend: User | null; id: string; name: string };
  const Parent = view<User>()({ friend: { name: true } });
  const fetchById = vi.fn(async () => []);
  const client = createClient({
    roots: { user: clientRoot<User, 'User'>('User') },
    transport: { fetchById },
    types: [{ fields: { friend: { type: 'User' } }, type: 'User' }],
  });
  client.write('User', { friend: { id: '2' }, id: '1' }, new Set(['friend.id']));
  const request = { user: { id: '1', view: Parent } };
  const observer = client.observeRequest(request, { mode: 'cache-only' });
  const listener = vi.fn();
  const dispose = observer.subscribe(listener);
  try {
    expect(observer.getSnapshot().status).toBe('missing');
    client.write('User', { id: '2', name: 'Ada' }, new Set(['name']));
    await Promise.resolve();
    expect(listener).toHaveBeenCalledTimes(1);
    expect(observer.getSnapshot().status).toBe('ready');
    const { user } = await client.request(request);
    expect((await client.readView(Parent, user)).data).toMatchObject({ friend: { name: 'Ada' } });
    expect(fetchById).not.toHaveBeenCalled();
    listener.mockClear();
    client.write('User', { friend: null, id: '1' }, new Set(['friend']));
    await Promise.resolve();
    expect(observer.getSnapshot().status).toBe('ready');
    client.write('User', { id: '2', name: 'Detached' }, new Set(['name']));
    await Promise.resolve();
    expect(listener).not.toHaveBeenCalled();
  } finally {
    dispose();
  }
});

test('parent requests detect coverage removed from normalized children and fetch it again', async () => {
  type User = {
    __typename: 'User';
    characters: Array<{ __typename: 'Character'; color: number; unitId: number }>;
    friend: User;
    id: string;
  };
  const Parent = view<User>()({ friend: { characters: { color: true, unitId: true } } });
  const server = { friend: { characters: [{ color: 3, unitId: 99 }], id: '2' }, id: '1' };
  const fetchById = vi.fn(async () => [server]);
  const client = createClient({
    roots: { user: clientRoot<User, 'User'>('User') },
    transport: { fetchById },
    types: [
      { fields: { characters: { embedded: 'Character' }, friend: { type: 'User' } }, type: 'User' },
    ],
  });
  client.write('User', server, new Set(['friend.characters.color', 'friend.characters.unitId']));
  const request = { user: { id: '1', view: Parent } };
  const observer = client.observeRequest(request, { mode: 'cache-only' });
  const listener = vi.fn();
  const dispose = observer.subscribe(listener);
  try {
    expect(observer.getSnapshot().status).toBe('ready');
    client.write('User', { characters: [{ color: 2 }], id: '2' }, new Set(['characters.color']));
    await Promise.resolve();
    expect(observer.getSnapshot().status).toBe('missing');
    expect(listener).toHaveBeenCalledTimes(1);
    const { user } = await client.request(request);
    expect(fetchById).toHaveBeenCalledTimes(1);
    expect((await client.readView(Parent, user)).data).toMatchObject({
      friend: { characters: [{ color: 3, unitId: 99 }] },
    });
    expect(observer.getSnapshot().status).toBe('ready');
  } finally {
    dispose();
  }
});

test('unchanged cached requests reuse completeness checks until the store changes', async () => {
  type User = { __typename: 'User'; id: string; name: string };
  const Name = view<User>()({ name: true });
  const fetchById = vi.fn(async () => [{ id: '1', name: 'Ada' }]);
  const client = createClient({
    roots: { user: clientRoot<User, 'User'>('User') },
    transport: { fetchById },
    types: [{ type: 'User' }],
  });
  const request = { user: { id: '1', view: Name } };
  await client.request(request);
  await client.request(request);
  const coverage = vi.spyOn(client.store, 'hasCoverage');
  await client.request(request);
  await client.request(request);
  expect(coverage).not.toHaveBeenCalled();
  client.write('User', { id: '1', name: 'Updated' }, new Set(['name']));
  await client.request(request);
  expect(coverage).toHaveBeenCalled();
  expect(fetchById).toHaveBeenCalledTimes(1);
});

type User = { __typename: 'User'; id: string; name: string };
const UserView = view<User>()({ id: true, name: true });
const request = { viewer: { view: UserView } };
const setup = () => {
  const fetchQuery = vi.fn(async () => ({ id: '1', name: 'Ada' }));
  const client = createClient({
    roots: { viewer: clientRoot<User | null, 'User'>('User') },
    transport: { fetchById: vi.fn(async () => []), fetchQuery },
    types: [{ type: 'User' }],
  });
  return { client, fetchQuery };
};

test('does not expose an incomplete cache selection or fetch missing view fields', async () => {
  const { client } = setup();
  client.write('User', { id: '1' }, new Set(['id']));
  const observer = client.observeRequest(
    { viewer: { id: '1', view: UserView } },
    { mode: 'cache-only' },
  );
  const dispose = observer.subscribe(() => {});
  expect(observer.getSnapshot()).toMatchObject({ data: undefined, status: 'missing' });
  client.write('User', { id: '1', name: 'Ada' }, new Set(['id', 'name']));
  const result = observer.getSnapshot();
  expect(result.status).toBe('ready');
  client.deleteRecord('User', '1');
  await expect(
    Promise.resolve().then(() => client.readView(UserView, result.data!.viewer)),
  ).rejects.toThrow(/cache/i);
  dispose();
});

test('reports a missing by-ID result after fetching and can recover on refetch', async () => {
  const fetchById = vi
    .fn()
    .mockResolvedValueOnce([])
    .mockResolvedValueOnce([{ id: '1', name: 'Ada' }]);
  const client = createClient({
    roots: { viewer: clientRoot('User') },
    transport: { fetchById },
    types: [{ type: 'User' }],
  });
  const observer = client.observeRequest({ viewer: { id: '1', view: UserView } });
  const dispose = observer.subscribe(() => {});
  try {
    expect(observer.getSnapshot()).toMatchObject({ isFetching: true, status: 'pending' });
    await observer.getSnapshot().refetch();
    expect(observer.getSnapshot()).toMatchObject({
      data: undefined,
      error: undefined,
      isFetching: false,
      status: 'missing',
    });

    await observer.getSnapshot().refetch();
    expect(observer.getSnapshot()).toMatchObject({
      data: { viewer: { id: '1' } },
      isFetching: false,
      status: 'ready',
    });
  } finally {
    dispose();
  }
});

test('reports initial failures without suspending or losing the original error', async () => {
  const { client, fetchQuery } = setup();
  const error = new Error('Offline');
  fetchQuery.mockRejectedValueOnce(error);
  const observer = client.observeRequest(request);
  const unsubscribe = observer.subscribe(() => {});
  await vi.waitFor(() =>
    expect(observer.getSnapshot()).toMatchObject({ error, isFetching: false, status: 'error' }),
  );
  unsubscribe();
});

test('notifies cache-only observers about optimistic deletion and rollback', async () => {
  const { client } = setup();
  await client.request(request);
  const observer = client.observeRequest(
    { viewer: { id: '1', view: UserView } },
    { mode: 'cache-only' },
  );
  const listener = vi.fn();
  const unsubscribe = observer.subscribe(listener);
  expect(observer.getSnapshot().status).toBe('ready');
  await Promise.resolve();
  listener.mockClear();
  const settle = client.store.optimisticUpdate(() => client.deleteRecord('User', '1'));
  await Promise.resolve();
  expect(listener).toHaveBeenCalled();
  expect(observer.getSnapshot().status).toBe('missing');
  settle();
  await Promise.resolve();
  expect(observer.getSnapshot().status).toBe('ready');
  unsubscribe();
});

test('awaits refresh completion, keeps usable data, exposes failures, and retries', async () => {
  const { client, fetchQuery } = setup();
  await client.request(request);
  const observer = client.observeRequest(request);
  const unsubscribe = observer.subscribe(() => {});
  await vi.waitFor(() => expect(observer.getSnapshot().isFetching).toBe(false));
  let reject!: (error: Error) => void;
  fetchQuery.mockImplementationOnce(
    () =>
      new Promise((_, fail) => {
        reject = fail;
      }),
  );
  const refresh = observer.getSnapshot().refetch();
  const failure = (async () => {
    await expect(refresh).rejects.toThrow('Offline');
  })();
  await vi.waitFor(() => expect(fetchQuery).toHaveBeenCalledTimes(2));
  expect(observer.getSnapshot()).toMatchObject({
    data: { viewer: { id: '1' } },
    isFetching: true,
    status: 'ready',
  });
  reject(new Error('Offline'));
  await failure;
  expect(observer.getSnapshot()).toMatchObject({
    data: { viewer: { id: '1' } },
    error: new Error('Offline'),
    isFetching: false,
    status: 'ready',
  });
  fetchQuery.mockResolvedValueOnce({ id: '1', name: 'Grace' });
  await observer.getSnapshot().refetch();
  expect(observer.getSnapshot().error).toBeUndefined();
  expect((await client.readView(UserView, observer.getSnapshot().data!.viewer)).data).toMatchObject(
    { name: 'Grace' },
  );
  unsubscribe();
});

test('tracks the complete stale-while-revalidate lifecycle and reports its background error', async () => {
  const { client, fetchQuery } = setup();
  await client.request(request);
  let reject!: (error: Error) => void;
  fetchQuery.mockImplementationOnce(
    () =>
      new Promise((_, fail) => {
        reject = fail;
      }),
  );
  const observer = client.observeRequest(request, { mode: 'stale-while-revalidate' });
  const unsubscribe = observer.subscribe(() => {});
  await vi.waitFor(() => expect(fetchQuery).toHaveBeenCalledTimes(2));
  expect(observer.getSnapshot()).toMatchObject({
    data: { viewer: { id: '1' } },
    isFetching: true,
    status: 'ready',
  });
  reject(new Error('Background failure'));
  await vi.waitFor(() =>
    expect(observer.getSnapshot()).toMatchObject({
      error: new Error('Background failure'),
      isFetching: false,
      status: 'ready',
    }),
  );
  unsubscribe();
});

test('deduplicates concurrent explicit refreshes and refuses network work for disabled or cache-only observers', async () => {
  const { client, fetchQuery } = setup();
  const observer = client.observeRequest(request);
  await observer.getSnapshot().refetch();
  const count = fetchQuery.mock.calls.length;
  await Promise.all([observer.getSnapshot().refetch(), observer.getSnapshot().refetch()]);
  expect(fetchQuery).toHaveBeenCalledTimes(count + 1);
  for (const options of [{ enabled: false }, { mode: 'cache-only' as const }]) {
    const passive = client.observeRequest(request, options);
    await expect(passive.getSnapshot().refetch()).rejects.toThrow(/disabled|cache-only/);
  }
  expect(fetchQuery).toHaveBeenCalledTimes(count + 1);
});
