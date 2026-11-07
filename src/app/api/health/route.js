import { json } from "@/lib/server/http";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET() {
  return json({
    success: true,
    message: "KKI Smart Connects API is running.",
  });
}
