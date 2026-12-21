import {
  FACTORY_SETTINGS_KEY,
  applySettingsPatch,
  parseSettingsOverride,
  parseSettingsPatch,
  resolveFactorySettings,
  type FactorySettings,
  type SettingsOverride,
  type SettingsPatch,
} from "@crispy-factory/contracts";
import type { PrismaClient } from "@prisma/client";

async function readGlobalOverrides(prisma: PrismaClient): Promise<SettingsOverride> {
  const row = await prisma.setting.findUnique({ where: { key: FACTORY_SETTINGS_KEY } });
  if (!row) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(row.valueJson);
  } catch {
    throw new Error(`Stored setting "${FACTORY_SETTINGS_KEY}" is not valid JSON`);
  }
  return parseSettingsOverride(parsed, "global");
}

export async function getGlobalSettings(prisma: PrismaClient): Promise<FactorySettings> {
  return resolveFactorySettings({ global: await readGlobalOverrides(prisma) });
}

export async function updateGlobalSettings(prisma: PrismaClient, input: unknown): Promise<FactorySettings> {
  const patch: SettingsPatch = parseSettingsPatch(input, "global");
  const current = await readGlobalOverrides(prisma);
  const next = applySettingsPatch(current, patch);
  const valueJson = JSON.stringify(next);
  await prisma.setting.upsert({
    where: { key: FACTORY_SETTINGS_KEY },
    create: { key: FACTORY_SETTINGS_KEY, valueJson },
    update: { valueJson },
  });
  return resolveFactorySettings({ global: next });
}
