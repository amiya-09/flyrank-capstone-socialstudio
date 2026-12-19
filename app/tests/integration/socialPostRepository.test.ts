import { createSocialPostRepository } from '../../src/repositories/socialPostRepository';
import { connectTestDb, createUser, truncateAll } from './helpers';

const prisma = connectTestDb();
const repo = createSocialPostRepository(prisma);

beforeEach(() => truncateAll(prisma));
afterAll(() => prisma.$disconnect());

describe('social_posts', () => {
  it('a new post starts as queued, revision 1, with no external_post_id', async () => {
    const userId = await createUser(prisma);
    const post = await repo.create(userId, { platform: 'x', caption: 'hello' });

    expect(post).toMatchObject({
      userId,
      platform: 'x',
      caption: 'hello',
      status: 'queued',
      revision: 1,
      externalPostId: null,
    });
  });

  it("user B cannot read user A's post (looks the same as a missing post)", async () => {
    const alice = await createUser(prisma);
    const bob = await createUser(prisma);
    const post = await repo.create(alice, { platform: 'instagram', caption: 'mine' });

    expect(await repo.findById(alice, post.id)).not.toBeNull();
    expect(await repo.findById(bob, post.id)).toBeNull();
    expect(await repo.listByUser(bob)).toEqual([]);
  });

  it('the same external_post_id cannot be stored twice for one platform', async () => {
    const userId = await createUser(prisma);
    const a = await repo.create(userId, { platform: 'x', caption: 'a' });
    const b = await repo.create(userId, { platform: 'x', caption: 'b' });
    await prisma.socialPost.update({ where: { id: a.id }, data: { externalPostId: 'post_1' } });

    await expect(
      prisma.socialPost.update({ where: { id: b.id }, data: { externalPostId: 'post_1' } }),
    ).rejects.toMatchObject({ code: 'P2002' });
  });

  it('a post must belong to an existing user', async () => {
    await expect(
      repo.create('00000000-0000-0000-0000-000000000000', { platform: 'x', caption: 'orphan' }),
    ).rejects.toMatchObject({ code: 'P2003' });
  });
});
