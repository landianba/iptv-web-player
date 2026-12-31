export const COLOR_THEME_IDS = ["ocean", "emerald", "sunset", "rose", "amber", "violet"] as const;
export type ColorThemeId = (typeof COLOR_THEME_IDS)[number];

export interface ColorThemeMeta {
  id: ColorThemeId;
  /** Translation key suffix, e.g. "themeOcean" */
  labelKey: string;
  /** Swatch gradient stops for the settings picker */
  swatch: [string, string, string];
}

export const COLOR_THEMES: readonly ColorThemeMeta[] = [
  { id: "ocean", labelKey: "themeOcean", swatch: ["#60a5fa", "#3b82f6", "#6366f1"] },
  { id: "emerald", labelKey: "themeEmerald", swatch: ["#6ee7b7", "#10b981", "#14b8a6"] },
  { id: "sunset", labelKey: "themeSunset", swatch: ["#fdba74", "#f97316", "#f43f5e"] },
  { id: "rose", labelKey: "themeRose", swatch: ["#f9a8d4", "#ec4899", "#d946ef"] },
  { id: "amber", labelKey: "themeAmber", swatch: ["#fde68a", "#f59e0b", "#fb923c"] },
  { id: "violet", labelKey: "themeViolet", swatch: ["#c4b5fd", "#8b5cf6", "#d946ef"] },
];

export const COLOR_THEME_STORAGE_KEY = "rtp2httpd-player-color-theme";

export function isColorThemeId(value: unknown): value is ColorThemeId {
  return typeof value === "string" && (COLOR_THEME_IDS as readonly string[]).includes(value);
}

export function getColorTheme(): ColorThemeId {
  try {
    const stored = localStorage.getItem(COLOR_THEME_STORAGE_KEY);
    if (isColorThemeId(stored)) return stored;
  } catch {
    // localStorage may be unavailable (private mode / embedded browser)
  }
  return "ocean";
}

export function applyColorTheme(id: ColorThemeId): void {
  if (typeof document === "undefined") return;
  const root = document.documentElement;
  if (id === "ocean") {
    delete root.dataset.colorTheme;
  } else {
    root.dataset.colorTheme = id;
  }
}

export function setColorTheme(id: ColorThemeId): void {
  try {
    localStorage.setItem(COLOR_THEME_STORAGE_KEY, id);
  } catch {
    // ignore storage failure, still apply for the current session
  }
  applyColorTheme(id);
}
