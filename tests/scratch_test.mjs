import { PGlite } from '../node_modules/@electric-sql/pglite/dist/index.js';

async function main() {
  const db = new PGlite();
  await db.exec(`
    CREATE TABLE test_inv (
      id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
      product_id UUID NOT NULL,
      branch_id UUID,
      quantity NUMERIC DEFAULT 0
    );
    CREATE UNIQUE INDEX idx_test_inv_unique ON test_inv(product_id, branch_id) NULLS NOT DISTINCT;
  `);

  const p1 = '11111111-1111-1111-1111-111111111111';
  try {
    await db.exec(`INSERT INTO test_inv (product_id, branch_id) VALUES ('${p1}', NULL) ON CONFLICT (product_id, branch_id) DO NOTHING;`);
    console.log('SUCCESS with ON CONFLICT (product_id, branch_id)');
  } catch (e) {
    console.error('ERROR with ON CONFLICT (product_id, branch_id):', e.message);
  }

  try {
    await db.exec(`INSERT INTO test_inv (product_id, branch_id) VALUES ('${p1}', NULL) ON CONFLICT (product_id, branch_id) DO NOTHING;`);
    const count = await db.query('SELECT count(*) FROM test_inv;');
    console.log('Row count after 2 inserts:', count.rows[0].count);
  } catch (e) {
    console.error('ERROR 2:', e.message);
  }
}

main().catch(console.error);
