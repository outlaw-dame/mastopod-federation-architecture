/**
 * The global label values every Bluesky client knows, with the behaviour @atproto/api's
 * moderation code gives them. They are not declared in any labeler's record. Kept free of
 * other imports so both the moderation routes and the ATProto projector can read it.
 */
export type LabelSeverity = "inform" | "alert" | "none";
export type LabelBlurs = "content" | "media" | "none";
export type LabelSetting = "ignore" | "warn" | "hide";

export interface GlobalLabelDefinitionView {
  identifier: string;
  /** Whether a viewer may change the setting. */
  configurable: boolean;
  defaultSetting: LabelSetting;
  adultOnly: boolean;
  blurs: LabelBlurs;
  severity: LabelSeverity;
  /** Whether the Bluesky app honours it when an author applies it to their own post. */
  selfApplicable: boolean;
}

/** As in @atproto/api 0.34 moderation/const/labels.ts (flags `adult`, `no-self`, `configurable`). */
export const GLOBAL_LABEL_DEFINITIONS: readonly GlobalLabelDefinitionView[] = Object.freeze([
  { identifier: "!hide", configurable: false, defaultSetting: "hide", adultOnly: false, blurs: "content", severity: "alert", selfApplicable: false },
  { identifier: "!warn", configurable: false, defaultSetting: "warn", adultOnly: false, blurs: "content", severity: "none", selfApplicable: false },
  { identifier: "!no-unauthenticated", configurable: false, defaultSetting: "hide", adultOnly: false, blurs: "content", severity: "none", selfApplicable: true },
  { identifier: "porn", configurable: true, defaultSetting: "hide", adultOnly: true, blurs: "media", severity: "none", selfApplicable: true },
  { identifier: "sexual", configurable: true, defaultSetting: "warn", adultOnly: true, blurs: "media", severity: "none", selfApplicable: true },
  { identifier: "nudity", configurable: true, defaultSetting: "ignore", adultOnly: false, blurs: "media", severity: "none", selfApplicable: true },
  { identifier: "graphic-media", configurable: true, defaultSetting: "warn", adultOnly: true, blurs: "media", severity: "none", selfApplicable: true },
] satisfies GlobalLabelDefinitionView[]);

/**
 * Global values an author can put on their own post and that Bluesky then honours: the
 * content-safety values and the "!no-unauthenticated" restriction (hide from logged-out
 * viewers). "!hide" and "!warn" carry the `no-self` flag and are left out.
 */
export const AT_SELF_APPLICABLE_GLOBAL_LABELS: readonly string[] = Object.freeze(
  GLOBAL_LABEL_DEFINITIONS.filter((definition) => definition.selfApplicable).map((definition) => definition.identifier),
);
