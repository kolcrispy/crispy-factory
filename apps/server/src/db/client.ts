import { PrismaClient } from "@prisma/client";
import { databaseUrl } from "../config";

export function createPrismaClient(dbPath: string): PrismaClient {
  return new PrismaClient({ datasourceUrl: databaseUrl(dbPath) });
}

export async function configureSqlite(prisma: PrismaClient): Promise<void> {
  await prisma.$queryRawUnsafe("PRAGMA journal_mode = WAL");
  await prisma.$queryRawUnsafe("PRAGMA busy_timeout = 5000");
}
