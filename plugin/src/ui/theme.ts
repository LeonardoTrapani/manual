import { StyleSheet } from "react-native";

/**
 * High-contrast monochrome palette tuned for Supernote Nomad e-ink displays.
 * No gradients, no shadows, no animations, crisp 1-2px borders, generous touch targets.
 */
export const EINK = {
  bg: "#FFFFFF",
  surface: "#F4F4F4",
  surfaceStrong: "#E6E6E6",
  fg: "#000000",
  muted: "#4A4A4A",
  border: "#1A1A1A",
  hairline: "#BDBDBD",
  inverseBg: "#000000",
  inverseFg: "#FFFFFF",
} as const;

export const sharedStyles = StyleSheet.create({
  card: {
    backgroundColor: EINK.bg,
    borderWidth: 1.5,
    borderColor: EINK.border,
    borderRadius: 6,
    padding: 14,
    marginBottom: 14,
  },
  subtleCard: {
    backgroundColor: EINK.surface,
    borderWidth: 1,
    borderColor: EINK.hairline,
    borderRadius: 6,
    padding: 12,
    marginBottom: 12,
  },
  sectionTitle: {
    fontSize: 18,
    fontWeight: "700",
    color: EINK.fg,
    marginBottom: 6,
  },
  eyebrow: {
    fontSize: 12,
    fontWeight: "700",
    letterSpacing: 1,
    color: EINK.muted,
    textTransform: "uppercase",
    marginBottom: 4,
  },
  bodyText: {
    fontSize: 15,
    lineHeight: 22,
    color: EINK.fg,
  },
  mutedText: {
    fontSize: 13,
    lineHeight: 19,
    color: EINK.muted,
  },
  row: {
    flexDirection: "row",
    alignItems: "center",
    flexWrap: "wrap",
    gap: 8,
  },
  rowBetween: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: 8,
  },
  primaryBtn: {
    backgroundColor: EINK.inverseBg,
    borderWidth: 1.5,
    borderColor: EINK.inverseBg,
    borderRadius: 6,
    minHeight: 46,
    paddingHorizontal: 16,
    paddingVertical: 10,
    alignItems: "center",
    justifyContent: "center",
  },
  primaryBtnText: {
    color: EINK.inverseFg,
    fontSize: 15,
    fontWeight: "700",
  },
  secondaryBtn: {
    backgroundColor: EINK.bg,
    borderWidth: 1.5,
    borderColor: EINK.border,
    borderRadius: 6,
    minHeight: 44,
    paddingHorizontal: 14,
    paddingVertical: 9,
    alignItems: "center",
    justifyContent: "center",
  },
  secondaryBtnText: {
    color: EINK.fg,
    fontSize: 14,
    fontWeight: "600",
  },
  disabledBtn: {
    opacity: 0.45,
  },
  pill: {
    borderWidth: 1,
    borderColor: EINK.border,
    borderRadius: 4,
    paddingHorizontal: 8,
    paddingVertical: 3,
    backgroundColor: EINK.surface,
  },
  pillText: {
    fontSize: 12,
    fontWeight: "700",
    color: EINK.fg,
  },
  divider: {
    height: 1,
    backgroundColor: EINK.hairline,
    marginVertical: 10,
  },
  imageFrame: {
    borderWidth: 1,
    borderColor: EINK.border,
    backgroundColor: EINK.bg,
    borderRadius: 4,
    overflow: "hidden",
    marginTop: 8,
    marginBottom: 10,
  },
});
