// Upload endpoint (aliases share one handler).
import { describeUpload, handleUpload } from "@/lib/handler";
import "@/lib/register";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
export const maxDuration = 300;

export const POST = handleUpload;
export const PUT = handleUpload;
export const GET = describeUpload;
