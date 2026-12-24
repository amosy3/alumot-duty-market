// Pool lists a duty manager saves for themselves and loads into a new auction: private to the owner, named uniquely per
// owner, optionally tied to a duty type, and holding only active members.
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { getPlatformProxy } from 'wrangler';
import { handleApi } from '../src/worker/api';
import { seededRng } from '../src/worker/engine';
import type { Env } from '../src/worker/env';
import type { Lists, Me, PoolList } from '../src/shared/types';

let env: Env;
let dispose: () => Promise<void>;
const NOW = '2026-12-24T08:00:00.000Z';

beforeAll(async () => {
  const proxy = await getPlatformProxy<Env>({ configPath: 'wrangler.jsonc', persist: false });
  env = { ...proxy.env, DEV_AUTH: '1', ADMIN_EMAILS: 'admin@test.com' } as Env;
  dispose = proxy.dispose;
});
afterAll(async () => dispose?.());

async function call<T = unknown>(who: string, method: string, path: string, body?: unknown) {
  const res = await handleApi(
    new Request(`http://localhost${path}`, {
      method,
      headers: { 'content-type': 'application/json', 'x-dev-email': who },
      body: body === undefined ? undefined : JSON.stringify(body),
    }),
    env,
    { now: NOW, rng: seededRng(3) },
  );
  return { status: res.status, data: (await res.json()) as T & { error?: string } };
}

const ADMIN = 'admin@test.com';
const OFFICER = 'officer@test.com';
const OTHER = 'other-officer@test.com';
const [DANA, YOSSI, NOA] = ['dana@test.com', 'yossi@test.com', 'noa@test.com'];
const ids: Record<string, number> = {};
let typeId = 0;
let listId = 0;

const mine = async (who = OFFICER) => (await call<PoolList[]>(who, 'GET', '/api/admin/pool-lists')).data;
const create = (body: unknown, who = OFFICER) => call<PoolList>(who, 'POST', '/api/admin/pool-lists', body);
const update = (id: number, body: unknown, who = OFFICER) => call<PoolList>(who, 'PUT', `/api/admin/pool-lists/${id}`, body);

describe('saved pool lists', () => {
  it('sets up: an admin, two duty managers and three people', async () => {
    const lists = (await call<Lists>(ADMIN, 'GET', '/api/lists')).data;
    for (const [email, name] of [[ADMIN, 'מנהל'], [OFFICER, 'אחראית'], [OTHER, 'אחראי נוסף'], [DANA, 'דנה'], [YOSSI, 'יוסי'], [NOA, 'נועה']]) {
      await call(email, 'POST', '/api/register', {
        fullName: name,
        branch: lists.branches[0].value,
        rank: lists.ranks[0].value,
        serviceStatus: lists.statuses[0].value,
        exemptionNote: '',
      });
      ids[email] = (await call<{ me: Me }>(email, 'GET', '/api/me')).data.me.id;
      if (email !== ADMIN) expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[email]}/approve`, {})).status).toBe(200);
    }
    for (const o of [OFFICER, OTHER]) expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[o]}/role`, { role: 'officer' })).status).toBe(200);
    typeId = lists.dutyTypes.find((d) => d.name === 'תורנות גנרית')!.id;
  });

  it('a duty manager saves a list for a duty type; nobody else sees it, and members cannot reach the lists at all', async () => {
    const r = await create({ name: '  שמירה – קבע  ', dutyTypeId: typeId, userIds: [ids[DANA], ids[YOSSI], ids[DANA]] });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ name: 'שמירה – קבע', dutyTypeId: typeId, userIds: [ids[DANA], ids[YOSSI]] });
    listId = r.data.id;
    expect(await mine()).toHaveLength(1);
    expect(await mine(OTHER)).toEqual([]);
    expect(await mine(ADMIN)).toEqual([]);
    expect((await call(DANA, 'GET', '/api/admin/pool-lists')).status).toBe(403);
    expect((await create({ name: 'שלי', dutyTypeId: null, userIds: [ids[NOA]] }, DANA)).status).toBe(403);
  });

  it('a list for any type, and the same name under another owner, are fine', async () => {
    const r = await create({ name: 'כולם', dutyTypeId: null, userIds: [ids[DANA], ids[YOSSI], ids[NOA]] });
    expect(r.status).toBe(200);
    expect(r.data.dutyTypeId).toBeNull();
    expect((await create({ name: 'שמירה – קבע', dutyTypeId: typeId, userIds: [ids[NOA]] }, OTHER)).status).toBe(200);
    expect((await mine()).map((l) => l.name).sort()).toEqual(['כולם', 'שמירה – קבע'].sort());
  });

  it('refuses a taken name, a missing name, an unknown duty type, and a list with nobody active in it', async () => {
    const taken = await create({ name: 'שמירה – קבע', dutyTypeId: null, userIds: [ids[NOA]] });
    expect(taken.status).toBe(409);
    expect(taken.data.error).toContain('בשם הזה');
    expect((await create({ name: '   ', dutyTypeId: null, userIds: [ids[NOA]] })).status).toBe(400);
    expect((await create({ name: 'x'.repeat(61), dutyTypeId: null, userIds: [ids[NOA]] })).status).toBe(400);
    expect((await create({ name: 'סוג חסר', dutyTypeId: 99999, userIds: [ids[NOA]] })).status).toBe(400);
    expect((await create({ name: 'ריקה', dutyTypeId: null, userIds: [] })).status).toBe(400);
    expect((await create({ name: 'זרים', dutyTypeId: null, userIds: [424242, -1, 'x'] })).status).toBe(400);
    const mixed = await create({ name: 'מעורבת', dutyTypeId: null, userIds: [ids[NOA], 424242] });
    expect(mixed.data.userIds).toEqual([ids[NOA]]);
    expect((await call(OFFICER, 'DELETE', `/api/admin/pool-lists/${mixed.data.id}`)).status).toBe(200);
  });

  it('only the owner changes a list; a rename cannot take another list’s name', async () => {
    expect((await update(listId, { name: 'גנבתי', dutyTypeId: null, userIds: [ids[NOA]] }, OTHER)).status).toBe(404);
    expect((await update(listId, { name: 'כולם', dutyTypeId: typeId, userIds: [ids[DANA]] })).status).toBe(409);
    const r = await update(listId, { name: 'שמירה – קבע וסדיר', dutyTypeId: typeId, userIds: [ids[DANA], ids[NOA]] });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ id: listId, name: 'שמירה – קבע וסדיר', userIds: [ids[DANA], ids[NOA]], updatedAt: NOW });
    expect((await mine()).find((l) => l.id === listId)?.userIds).toEqual([ids[DANA], ids[NOA]]);
    expect((await update(424242, { name: 'אין', dutyTypeId: null, userIds: [ids[NOA]] })).status).toBe(404);
  });

  it('someone who left stays in the saved list until it is saved again, and is dropped then', async () => {
    expect((await call(ADMIN, 'POST', `/api/admin/users/${ids[NOA]}/leave`, {})).status).toBe(200);
    expect((await mine()).find((l) => l.id === listId)?.userIds).toEqual([ids[DANA], ids[NOA]]);
    const r = await update(listId, { name: 'שמירה – קבע וסדיר', dutyTypeId: typeId, userIds: [ids[DANA], ids[NOA]] });
    expect(r.data.userIds).toEqual([ids[DANA]]);
  });

  it('only the owner deletes a list', async () => {
    expect((await call(OTHER, 'DELETE', `/api/admin/pool-lists/${listId}`)).status).toBe(404);
    expect((await call(OFFICER, 'DELETE', `/api/admin/pool-lists/${listId}`)).status).toBe(200);
    expect((await call(OFFICER, 'DELETE', `/api/admin/pool-lists/${listId}`)).status).toBe(404);
    expect((await mine()).map((l) => l.name)).toEqual(['כולם']);
  });

  it('keeps each owner to fifty lists', async () => {
    for (let i = (await mine(OTHER)).length; i < 50; i++)
      expect((await create({ name: `רשימה ${i}`, dutyTypeId: null, userIds: [ids[DANA]] }, OTHER)).status).toBe(200);
    const over = await create({ name: 'עוד אחת', dutyTypeId: null, userIds: [ids[DANA]] }, OTHER);
    expect(over.status).toBe(409);
    expect(over.data.error).toContain('50');
    expect((await create({ name: 'עוד אחת', dutyTypeId: null, userIds: [ids[DANA]] })).status).toBe(200);
  });
});
