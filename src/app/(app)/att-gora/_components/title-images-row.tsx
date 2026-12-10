/**
 * "Titeln Palworld saknar bild" överst på Att göra: aktiva titlar utan packbild
 * (src/server/titles/missing-image.ts). Bilderna är riktiga produktbilder som läggs in i
 * public/packs (@/lib/pack-image); en titel som inte är en vara vi säljer arkiveras i stället.
 * Länken går till Inköpspriser, där titlarna listas. Bara ägare och admin (tom lista för
 * andra).
 */

import Link from "next/link";

export function TitleImagesRow({ title }: { title: string | null }) {
  if (!title) return null;
  return (
    <section
      aria-label="Titlar utan bild"
      className="rise mb-0 flex items-center justify-between gap-3 rounded-md border border-line bg-surface px-4 py-3 max-md:px-3 max-md:py-2"
    >
      <p className="min-w-0 text-base text-fg max-md:text-sm">
        {`${title}. Appen visar initialer i stället för packet tills en riktig produktbild finns. Skicka en officiell bild på varan, eller arkivera titeln om den inte säljs.`}
      </p>
      <Link
        href="/inkopspriser"
        className="inline-flex min-h-11 min-w-11 shrink-0 items-center justify-center text-sm text-muted underline-offset-2 hover:underline"
      >
        Visa titlarna
      </Link>
    </section>
  );
}
