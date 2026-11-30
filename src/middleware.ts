// POST / reaches the upload handler: a page and a route handler can't share "/", so the
// root path is rewritten for non-GET requests only. GET / still renders the upload page.
import { NextResponse, type NextRequest } from "next/server";

export function middleware(req: NextRequest) {
  if (req.method !== "GET" && req.method !== "HEAD" && req.nextUrl.pathname === "/") {
    const url = req.nextUrl.clone();
    url.pathname = "/api/run";
    return NextResponse.rewrite(url);
  }
  return NextResponse.next();
}

export const config = { matcher: ["/"] };
