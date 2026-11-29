import type { MetadataRoute } from "next";

/** CRM interno: nessuna pagina va indicizzata. */
export default function robots(): MetadataRoute.Robots {
  return { rules: { userAgent: "*", disallow: "/" } };
}
