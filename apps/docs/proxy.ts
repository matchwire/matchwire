import { docsI18n } from "@/lib/i18n";
import type { NextRequest } from "next/server";
import { NextResponse } from "next/server";

export function proxy(request: NextRequest) {
  const { pathname } = request.nextUrl;
  const defaultPrefix = `/${docsI18n.defaultLanguage}`;
  if (pathname === defaultPrefix || pathname.startsWith(`${defaultPrefix}/`)) {
    const destination = request.nextUrl.clone();
    destination.pathname = pathname.slice(defaultPrefix.length) || "/";
    return NextResponse.redirect(destination);
  }
  return NextResponse.next();
}

export const config = {
  matcher: ["/((?!api|schema|_next/static|_next/image|favicon.ico|icon.svg|.*\\..*).*)"],
};
