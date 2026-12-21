import {
  parseSettingsOverride,
  resolveFactorySettings,
  type FactorySettings,
  type SettingsOverride,
} from "@crispy-factory/contracts";
import type { Item, Project } from "@prisma/client";

export function projectSettingsOverride(project: Pick<Project, "settingsJson">): SettingsOverride {
  let parsed: unknown;
  try {
    parsed = JSON.parse(project.settingsJson);
  } catch {
    parsed = {};
  }
  return parseSettingsOverride(parsed, "project");
}

export function itemSettingsOverride(item: Pick<Item, "settingsJson">): SettingsOverride {
  let parsed: unknown;
  try {
    parsed = JSON.parse(item.settingsJson);
  } catch {
    parsed = {};
  }
  return parseSettingsOverride(parsed, "item");
}

export function resolveProjectSettings(global: FactorySettings, project: Project): FactorySettings {
  return resolveFactorySettings({ global, project: projectSettingsOverride(project) });
}

export function resolveItemSettings(
  global: FactorySettings,
  project: Project,
  item: Item,
): FactorySettings {
  return resolveFactorySettings({
    global,
    project: projectSettingsOverride(project),
    item: itemSettingsOverride(item),
  });
}
