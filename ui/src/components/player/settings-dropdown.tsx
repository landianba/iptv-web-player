import { clsx } from "clsx";
import { Settings } from "lucide-react";
import { memo, useEffect, useRef, useState } from "react";
import { usePlayerTranslation } from "../../hooks/use-player-translation";
import { COLOR_THEMES, type ColorThemeId, getColorTheme, setColorTheme } from "../../lib/color-themes";
import { LOCALE_OPTIONS, type Locale } from "../../lib/locale";
import {
  PICTURE_IN_PICTURE_MODE_LABEL_KEYS,
  PICTURE_IN_PICTURE_MODES,
  type PictureInPictureMode,
  PLAYER_APPEARANCE_LABEL_KEYS,
  PLAYER_APPEARANCES,
  type PlayerAppearance,
  THEME_LABEL_KEYS,
  THEME_MODES,
  type ThemeMode,
} from "../../types/ui";
import { LabeledSwitch } from "../ui/labeled-switch";
import { SelectBox } from "../ui/select-box";

interface SettingsDropdownProps {
  locale: Locale;
  onLocaleChange: (locale: Locale) => void;
  theme: ThemeMode;
  onThemeChange: (theme: ThemeMode) => void;
  appearance: PlayerAppearance;
  onAppearanceChange: (appearance: PlayerAppearance) => void;
  pictureInPictureMode: PictureInPictureMode;
  onPictureInPictureModeChange: (mode: PictureInPictureMode) => void;
  seamlessSwitch: boolean;
  onSeamlessSwitchChange: (enabled: boolean) => void;
  autoDeinterlace: boolean;
  onAutoDeinterlaceChange: (enabled: boolean) => void;
  pictureEnhancement: boolean;
  onPictureEnhancementChange: (enabled: boolean) => void;
  showSeamlessSwitch?: boolean;
  showPictureInPictureMode?: boolean;
  showVideoProcessing?: boolean;
}

const SETTING_LABEL_CLASS = "block px-0.5 font-medium text-slate-500 text-xs leading-4 dark:text-blue-50/55";
const SETTING_SWITCH_CLASS = "min-h-6 gap-3 px-0.5";
const SETTING_SWITCH_LABEL_CLASS = "flex-1 font-medium text-slate-600 text-xs leading-4 dark:text-blue-50/65";
const SETTING_SWITCH_CONTROL_CLASS =
  "border-blue-900/10 bg-slate-200/75 shadow-inner data-[state=checked]:border-blue-300/35 data-[state=checked]:bg-blue-500 data-[state=checked]:shadow-[0_0_16px_rgba(var(--player-accent-rgb),0.24)] dark:border-blue-100/10 dark:bg-slate-800/80";
const SETTINGS_POPOVER_ID = "player-settings-popover";

interface SettingSelectProps<Value extends string> {
  id: string;
  label: string;
  value: Value;
  options: readonly { value: Value; label: string }[];
  onChange: (value: Value) => void;
}

function SettingSelect<Value extends string>({ id, label, value, options, onChange }: SettingSelectProps<Value>) {
  return (
    <div className="grid grid-cols-[5.75rem_minmax(0,1fr)] items-center gap-2">
      <label htmlFor={id} className={SETTING_LABEL_CLASS}>
        {label}
      </label>
      <SelectBox
        id={id}
        value={value}
        onChange={(event) => onChange(event.target.value as Value)}
        variant="sm"
        containerClassName="w-full min-w-0"
        aria-label={label}
      >
        {options.map((option) => (
          <option key={option.value} value={option.value}>
            {option.label}
          </option>
        ))}
      </SelectBox>
    </div>
  );
}

function SettingsDropdownComponent({
  locale,
  onLocaleChange,
  theme,
  onThemeChange,
  appearance,
  onAppearanceChange,
  pictureInPictureMode,
  onPictureInPictureModeChange,
  seamlessSwitch,
  onSeamlessSwitchChange,
  autoDeinterlace,
  onAutoDeinterlaceChange,
  pictureEnhancement,
  onPictureEnhancementChange,
  showSeamlessSwitch = true,
  showPictureInPictureMode = false,
  showVideoProcessing = true,
}: SettingsDropdownProps) {
  const t = usePlayerTranslation(locale);
  const [isOpen, setIsOpen] = useState(false);
  const [colorTheme, setColorThemeState] = useState<ColorThemeId>(() => getColorTheme());
  const dropdownRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const themeOptions = THEME_MODES.map((value) => ({ value, label: t(THEME_LABEL_KEYS[value]) }));
  const appearanceOptions = PLAYER_APPEARANCES.map((value) => ({
    value,
    label: t(PLAYER_APPEARANCE_LABEL_KEYS[value]),
  }));
  const pictureInPictureModeOptions = PICTURE_IN_PICTURE_MODES.map((value) => ({
    value,
    label: t(PICTURE_IN_PICTURE_MODE_LABEL_KEYS[value]),
  }));

  useEffect(() => {
    if (!isOpen) return;

    const handlePointerDown = (event: PointerEvent) => {
      if (!dropdownRef.current?.contains(event.target as Node)) setIsOpen(false);
    };
    const handleKeyDown = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      setIsOpen(false);
      triggerRef.current?.focus();
    };

    document.addEventListener("pointerdown", handlePointerDown);
    document.addEventListener("keydown", handleKeyDown);
    return () => {
      document.removeEventListener("pointerdown", handlePointerDown);
      document.removeEventListener("keydown", handleKeyDown);
    };
  }, [isOpen]);

  return (
    <div ref={dropdownRef} className="relative size-8 md:size-9">
      <button
        ref={triggerRef}
        type="button"
        onClick={() => setIsOpen((open) => !open)}
        aria-haspopup="dialog"
        aria-expanded={isOpen}
        aria-controls={SETTINGS_POPOVER_ID}
        className="player-performance-effect player-performance-motion flex size-8 cursor-pointer items-center justify-center rounded-xl border border-transparent p-0 text-slate-500 transition-[color,background-color,border-color,box-shadow,transform] motion-reduce:transition-none hover:border-blue-400/20 hover:bg-blue-400/10 hover:text-blue-700 hover:shadow-[0_0_18px_rgba(var(--player-accent-rgb),0.1)] motion-safe:active:scale-95 dark:text-slate-400 dark:hover:text-blue-200 md:size-9"
        title={t("settings")}
      >
        <Settings className="h-5 w-5" />
      </button>

      {isOpen && (
        <div
          id={SETTINGS_POPOVER_ID}
          role="dialog"
          aria-label={t("settings")}
          className="player-performance-panel-background player-performance-effect player-performance-gradient absolute top-full right-0 z-50 mt-1 max-h-[calc(100vh-4rem)] w-60 max-w-[calc(100vw-1rem)] overflow-y-auto rounded-2xl border border-blue-900/12 bg-[linear-gradient(145deg,rgba(var(--player-panel-light-rgb),0.96),rgba(var(--player-panel-light-2-rgb),0.92))] p-0 shadow-[0_20px_55px_rgba(var(--player-accent-deep-rgb),0.18),inset_0_1px_0_rgba(255,255,255,0.82)] dark:border-blue-100/15 dark:bg-[linear-gradient(145deg,rgba(var(--player-panel-dark-rgb),0.94),rgba(var(--player-panel-dark-2-rgb),0.9))] dark:shadow-[0_22px_60px_rgba(1,7,24,0.62),inset_0_1px_0_rgba(255,255,255,0.08)]"
        >
          <div className="space-y-2.5 p-2.5">
            <SettingSelect
              id="player-settings-locale"
              label={t("language")}
              value={locale}
              options={LOCALE_OPTIONS}
              onChange={onLocaleChange}
            />
            <SettingSelect
              id="player-settings-theme"
              label={t("theme")}
              value={theme}
              options={themeOptions}
              onChange={onThemeChange}
            />
            <div className="space-y-1.5">
              <span className={SETTING_LABEL_CLASS}>{t("colorTheme")}</span>
              <div
                id="player-settings-color-theme"
                role="radiogroup"
                aria-label={t("colorTheme")}
                className="grid grid-cols-3 gap-1.5 px-0.5"
              >
                {COLOR_THEMES.map((option) => {
                  const active = colorTheme === option.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="radio"
                      aria-checked={active}
                      data-color-theme-id={option.id}
                      title={t(option.labelKey as Parameters<typeof t>[0])}
                      onClick={() => {
                        setColorTheme(option.id);
                        setColorThemeState(option.id);
                      }}
                      className={clsx(
                        "group flex cursor-pointer flex-col items-center gap-1 rounded-xl border p-1 transition-[transform,border-color,box-shadow,background-color] duration-200 motion-safe:active:scale-95",
                        active
                          ? "border-blue-400/80 bg-blue-50/70 shadow-[0_4px_14px_-6px_rgba(var(--player-accent-rgb),0.55)] dark:border-blue-300/60 dark:bg-blue-400/12"
                          : "border-slate-200/80 bg-white/45 hover:border-blue-300/60 hover:bg-white/70 dark:border-white/10 dark:bg-white/5 dark:hover:border-blue-300/35 dark:hover:bg-white/10",
                      )}
                    >
                      <span
                        aria-hidden="true"
                        className="h-6 w-full rounded-lg shadow-[inset_0_1px_0_rgba(255,255,255,0.45),0_2px_6px_rgba(0,0,0,0.18)]"
                        style={{
                          background: `linear-gradient(135deg, ${option.swatch[0]} 0%, ${option.swatch[1]} 52%, ${option.swatch[2]} 100%)`,
                        }}
                      />
                      <span
                        className={clsx(
                          "max-w-full truncate font-medium text-[11px] leading-3.5",
                          active
                            ? "text-blue-700 dark:text-blue-100"
                            : "text-slate-500 dark:text-blue-50/60",
                        )}
                      >
                        {t(option.labelKey as Parameters<typeof t>[0])}
                      </span>
                    </button>
                  );
                })}
              </div>
            </div>
            <SettingSelect
              id="player-settings-appearance"
              label={t("appearance")}
              value={appearance}
              options={appearanceOptions}
              onChange={onAppearanceChange}
            />
            {showPictureInPictureMode && (
              <SettingSelect
                id="player-settings-picture-in-picture-mode"
                label={t("pictureInPictureMode")}
                value={pictureInPictureMode}
                options={pictureInPictureModeOptions}
                onChange={onPictureInPictureModeChange}
              />
            )}

            {/* Seamless channel/source switch (dual-slot preload) */}
            {showSeamlessSwitch && (
              <LabeledSwitch
                label={t("seamlessSwitch")}
                checked={seamlessSwitch}
                onCheckedChange={onSeamlessSwitchChange}
                className={SETTING_SWITCH_CLASS}
                labelClassName={SETTING_SWITCH_LABEL_CLASS}
                switchClassName={SETTING_SWITCH_CONTROL_CLASS}
              />
            )}

            {/* Video processing group: deinterlace + picture enhancement.
                Both only take effect for 1080p-and-below content, so the
                resolution caveat is stated once as a shared group note. */}
            {showVideoProcessing && (
              <div className="space-y-2.5 border-blue-900/10 border-t pt-2.5 dark:border-blue-100/10">
                <div className="px-0.5">
                  <span className="block whitespace-nowrap text-[11px] text-slate-400 leading-4 dark:text-blue-50/35">
                    {t("resolutionLimitHint")}
                  </span>
                </div>

                {/* Automatic deinterlacing (metadata-declared interlaced, ≤1080 content only) */}
                <LabeledSwitch
                  label={t("deinterlace")}
                  checked={autoDeinterlace}
                  onCheckedChange={onAutoDeinterlaceChange}
                  className={SETTING_SWITCH_CLASS}
                  labelClassName={SETTING_SWITCH_LABEL_CLASS}
                  switchClassName={SETTING_SWITCH_CONTROL_CLASS}
                />

                {/* Picture enhancement (WebGL post-processing inside the render gate) */}
                <LabeledSwitch
                  label={t("pictureEnhancement")}
                  checked={pictureEnhancement}
                  onCheckedChange={onPictureEnhancementChange}
                  className={SETTING_SWITCH_CLASS}
                  labelClassName={SETTING_SWITCH_LABEL_CLASS}
                  switchClassName={SETTING_SWITCH_CONTROL_CLASS}
                />
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}

export const SettingsDropdown = memo(SettingsDropdownComponent);
