import type { MetadataRoute } from "next";

/**
 * robots.txt: Binderlab är ett internt verktyg (inloggning, butikens portal, påfyllarnas
 * sidor), inget som ska synas i sökmotorer. Inga sökrobotar någonstans. Proxyn släpper
 * igenom /robots.txt utan inloggning (src/proxy.ts).
 */
export default function robots(): MetadataRoute.Robots {
  return { rules: { userAgent: "*", disallow: "/" } };
}
