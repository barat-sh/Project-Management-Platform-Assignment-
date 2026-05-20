import 'dotenv/config';
import { defineConfig } from 'prisma/config';
import { PrismaPg } from '@prisma/adapter-pg';
import { Pool } from 'pg';

const url = process.env.DATABASE_URL || '';
const ssl = url.includes('sslmode=require') ? { rejectUnauthorized: false } : undefined;

export default defineConfig({
  schema: './prisma/schema.prisma',
  migrate: {
    async adapter() {
      const pool = new Pool({ connectionString: url, ssl });
      return new PrismaPg(pool);
    },
    url,
  },
});
