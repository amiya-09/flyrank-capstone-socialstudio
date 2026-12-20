import { connectTestDb, truncateAll } from './helpers';

const prisma = connectTestDb();

beforeEach(() => truncateAll(prisma));
afterAll(() => prisma.$disconnect());

interface Column {
  table_name: string;
  column_name: string;
  is_nullable: 'YES' | 'NO';
  column_default: string | null;
}

describe('migrations', () => {
  it('create the core tables with the expected columns', async () => {
    const cols = await prisma.$queryRaw<Column[]>`
      SELECT table_name, column_name, is_nullable, column_default
      FROM information_schema.columns
      WHERE table_schema = 'public'
        AND table_name IN ('users', 'campaigns', 'social_posts', 'idempotency_keys')
      ORDER BY table_name, ordinal_position`;
    const byTable = (t: string) => cols.filter((c) => c.table_name === t).map((c) => c.column_name);

    expect(byTable('users')).toEqual(['id', 'email', 'created_at']);
    expect(byTable('social_posts')).toEqual([
      'id', 'user_id', 'platform', 'caption', 'status', 'revision',
      'external_post_id', 'created_at', 'updated_at',
      // added with campaigns and scheduling
      'attempts', 'campaign_id', 'last_error', 'lease_expires_at', 'media', 'next_attempt_at', 'scheduled_at',
    ]);
    expect(byTable('campaigns')).toEqual(['id', 'user_id', 'link', 'scheduled_at', 'created_at']);
    expect(byTable('idempotency_keys')).toEqual([
      'id', 'user_id', 'key', 'request_hash', 'response_status', 'response_body', 'created_at',
    ]);

    const col = (t: string, c: string) => cols.find((x) => x.table_name === t && x.column_name === c);
    expect(col('social_posts', 'status')?.column_default).toContain("'queued'");
    expect(col('social_posts', 'revision')?.column_default).toBe('1');
    expect(col('social_posts', 'external_post_id')?.is_nullable).toBe('YES');
    expect(col('social_posts', 'user_id')?.is_nullable).toBe('NO');
    expect(col('idempotency_keys', 'user_id')?.is_nullable).toBe('NO');
    expect(col('social_posts', 'attempts')?.column_default).toBe('0');
    expect(col('social_posts', 'lease_expires_at')?.is_nullable).toBe('YES');
    expect(col('social_posts', 'next_attempt_at')?.is_nullable).toBe('NO');
    expect(col('campaigns', 'user_id')?.is_nullable).toBe('NO');
  });

  it('limit status to queued, publishing, published, failed', async () => {
    const rows = await prisma.$queryRaw<{ v: string }[]>`
      SELECT unnest(enum_range(NULL::"PostStatus"))::text AS v`;
    expect(rows.map((r) => r.v)).toEqual(['queued', 'publishing', 'published', 'failed']);
  });
});
