/**
 * KIOSK_API_ENABLED: tar servern emot anrop från Binderlab Automat (/api/automat/v1/*)?
 *
 * PÅSLAGET som standard (samma form som src/server/vndy/push-flag.ts). Bara ett uttryckligt
 * nej stänger av: "false", "0", "off", "no" eller "nej" (stora eller små bokstäver). Avstängt
 * svarar varje anrop 503 {error: "Tillfälligt avstängt."}; automaten fortsätter sälja utan
 * nät och skickar det som väntar när det slås på igen.
 */

const OFF = new Set(["false", "0", "off", "no", "nej"]);

export function kioskApiEnabled(env: Record<string, string | undefined> = process.env): boolean {
  const v = env.KIOSK_API_ENABLED?.trim().toLowerCase();
  return v === undefined || !OFF.has(v);
}
