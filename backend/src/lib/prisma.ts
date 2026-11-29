import { PrismaPg } from "@prisma/adapter-pg";
import { PrismaClient, type Prisma } from "@prisma/client";

const adapter = new PrismaPg({
  connectionString: process.env.DATABASE_URL,
});

export const prisma = new PrismaClient({ adapter });

/** The app's Prisma client or an interactive-transaction client (`tx`). */
export type DbClient = PrismaClient | Prisma.TransactionClient;
