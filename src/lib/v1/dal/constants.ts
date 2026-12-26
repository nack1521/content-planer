export const V1_PLATFORMS = [
  "tiktok",
  "instagram",
  "youtube",
  "facebook",
  "x",
] as const;

export type V1Platform = (typeof V1_PLATFORMS)[number];

export const V1_THEMES = ["light", "dark", "system"] as const;
export type V1Theme = (typeof V1_THEMES)[number];

export const MODULE_KEYS = [
  "summary",
  "planner",
  "tasks",
  "calendar",
  "ideas",
  "jobs",
  "items",
  "expenses",
  "finance",
] as const;

export type ModuleKey = (typeof MODULE_KEYS)[number];

export const TEMPLATE_MODULES = ["job", "content", "task"] as const;
export type TemplateModuleKey = (typeof TEMPLATE_MODULES)[number];

export const TEMPLATE_AUDIENCES = [
  "creator",
  "manager",
  "kol",
  "secretary",
] as const;
export type TemplateAudience = (typeof TEMPLATE_AUDIENCES)[number];
