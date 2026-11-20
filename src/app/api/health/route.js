import { json } from "@/lib/server/http";
import { livekitDiagnostics } from "@/lib/server/livekitToken";
import { translationDiagnostics } from "@/lib/server/translateDiagnostics";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  return json({
    success: true,
    message: "KKI Smart Connects API is running.",
    checks: {
      // Ops-visible readiness. NON-SENSITIVE by construction: booleans, environment-variable
      // NAMES and a URL scheme only — never a key, a secret, or the full URL.
      livekit: livekitDiagnostics(),
      // Same contract for the translation plane: which key variable supplied the provider, whether
      // the key-less fallback is armed, and whether queue mode has its Redis.
      translation: translationDiagnostics(),
    },
  });
}
